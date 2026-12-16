import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cdk from 'aws-cdk-lib'
import type * as acm from 'aws-cdk-lib/aws-certificatemanager'
import * as bedrock from 'aws-cdk-lib/aws-bedrock'
import * as budgets from 'aws-cdk-lib/aws-budgets'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs'
import * as logs from 'aws-cdk-lib/aws-logs'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as targets from 'aws-cdk-lib/aws-route53-targets'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import * as sns from 'aws-cdk-lib/aws-sns'
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions'
import type { Construct } from 'constructs'
import { EMBEDDING_MODEL, MODELS } from '../../src/config/models'
import { LIMITS } from '../../src/config/limits'

export interface IncidentLabProps extends cdk.StackProps {
  /**
   * Custom domain. Left out until the NS delegation resolves: the site is then
   * served on the CloudFront default domain (see scripts/deploy.sh).
   */
  domain?: { name: string; zone: route53.IHostedZone; certificate: acm.ICertificate }
  alarmEmail: string
  monthlyBudgetUsd: number
  dailyBudgetUsd: number
  runsPerIpPerHour: number
  /** Reserved concurrency for the agent function (0 = none). */
  agentConcurrency: number
  /** Create tagged application inference profiles (cost attribution). */
  appInferenceProfiles: boolean
}

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')

export class IncidentLabStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: IncidentLabProps) {
    super(scope, id, props)
    const { account, region } = this

    // ── Alarms channel ──────────────────────────────────────────────────────
    const topic = new sns.Topic(this, 'AlarmTopic', { displayName: 'IncidentLab alarms' })
    topic.addSubscription(new subs.EmailSubscription(props.alarmEmail))
    const alarmAction = new cwActions.SnsAction(topic)

    // ── State: budget counters + rate-limit windows (TTL-expired) ───────────
    const table = new dynamodb.TableV2(this, 'GuardTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    })
    const salt = new secretsmanager.Secret(this, 'IpHashSalt', {
      description: 'Salt for pseudonymising visitor IPs in rate-limit keys',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    })

    // ── Bedrock: one tagged application inference profile per model ─────────
    // Requests through these profiles carry the tag project=incidentlab into
    // billing, so Cost Explorer and the budget below can see this project's
    // Bedrock spend separately from everything else in the account.
    const systemProfileArn = (id: string) => `arn:aws:bedrock:${region}:${account}:inference-profile/${id}`
    const modelArns: Record<string, string> = {}
    const invokeResources: string[] = []
    for (const m of MODELS) {
      invokeResources.push(systemProfileArn(m.profileId), `arn:aws:bedrock:*::foundation-model/${m.foundationModelId}`)
      // Global profiles authorise the model with an empty region in the ARN.
      if (m.geo === 'global') invokeResources.push(`arn:aws:bedrock:::foundation-model/${m.foundationModelId}`)
      if (props.appInferenceProfiles) {
        const p = new bedrock.CfnApplicationInferenceProfile(this, `Profile-${m.key.replace(/\W/g, '')}`, {
          inferenceProfileName: `incidentlab-${m.key.replace(/[^a-zA-Z0-9]/g, '-')}`,
          description: `IncidentLab: ${m.label}`,
          modelSource: { copyFrom: systemProfileArn(m.profileId) },
          tags: [{ key: 'project', value: 'incidentlab' }],
        })
        modelArns[m.key] = p.attrInferenceProfileArn
        invokeResources.push(p.attrInferenceProfileArn)
      }
    }

    const fnDefaults: Partial<nodejs.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      projectRoot: ROOT,
      depsLockFilePath: path.join(ROOT, 'pnpm-lock.yaml'),
      bundling: { minify: true, sourceMap: true, target: 'node22', externalModules: [] },
    }
    const logGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY })

    // ── MCP server (only reachable with IAM credentials) ────────────────────
    const mcpFn = new nodejs.NodejsFunction(this, 'McpFn', {
      ...fnDefaults,
      entry: path.join(ROOT, 'src/lambda/mcp-handler.ts'),
      description: 'IncidentLab MCP server (stateless Streamable HTTP)',
      memorySize: 512,
      timeout: cdk.Duration.seconds(25),
      logGroup: logGroup('Mcp'),
      environment: { MAX_ROLE: 'investigator', NODE_OPTIONS: '--enable-source-maps' },
    })
    // The MCP server may only create embeddings — no chat models.
    mcpFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: [`arn:aws:bedrock:${region}::foundation-model/${EMBEDDING_MODEL.id}`] }),
    )
    const mcpUrl = mcpFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM })

    // ── Agent (streams its trace to the browser) ─────────────────────────────
    const agentFn = new nodejs.NodejsFunction(this, 'AgentFn', {
      ...fnDefaults,
      entry: path.join(ROOT, 'src/lambda/agent-handler.ts'),
      description: 'IncidentLab investigation agent (Bedrock Converse + MCP client)',
      memorySize: 1024,
      timeout: cdk.Duration.seconds(Math.ceil(LIMITS.maxRunMs / 1000) + 15),
      logGroup: logGroup('Agent'),
      ...(props.agentConcurrency > 0 ? { reservedConcurrentExecutions: props.agentConcurrency } : {}),
      environment: {
        MCP_URL: mcpUrl.url,
        TABLE_NAME: table.tableName,
        SALT_SECRET_ARN: salt.secretArn,
        DAILY_BUDGET_USD: String(props.dailyBudgetUsd),
        RUNS_PER_IP_PER_HOUR: String(props.runsPerIpPerHour),
        INCIDENTLAB_MODEL_ARNS: cdk.Stack.of(this).toJsonString(modelArns),
        NODE_OPTIONS: '--enable-source-maps',
      },
    })
    agentFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: invokeResources }))
    // Only the two calls the guards make: no Scan, no Delete.
    agentFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [table.tableArn] }))
    salt.grantRead(agentFn)
    mcpFn.grantInvokeUrl(agentFn)
    const agentUrl = agentFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM, invokeMode: lambda.InvokeMode.RESPONSE_STREAM })

    // ── Static site + CDN ────────────────────────────────────────────────────
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    })

    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          override: true,
          contentSecurityPolicy:
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        },
        strictTransportSecurity: { override: true, accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true },
        contentTypeOptions: { override: true },
        frameOptions: { override: true, frameOption: cloudfront.HeadersFrameOption.DENY },
        referrerPolicy: { override: true, referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN },
      },
    })

    const apiOriginRequest = new cloudfront.OriginRequestPolicy(this, 'ApiOriginRequest', {
      comment: 'IncidentLab API: query string + viewer address (for per-visitor rate limits)',
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList('CloudFront-Viewer-Address'),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
    })

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'IncidentLab',
      ...(props.domain
        ? {
            domainNames: [props.domain.name],
            certificate: props.domain.certificate,
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {}),
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: securityHeaders,
        compress: true,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: origins.FunctionUrlOrigin.withOriginAccessControl(agentUrl, { readTimeout: cdk.Duration.seconds(60) }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: apiOriginRequest,
          responseHeadersPolicy: securityHeaders,
          compress: false,
        },
      },
    })

    new s3deploy.BucketDeployment(this, 'DeploySite', {
      sources: [s3deploy.Source.asset(path.join(ROOT, 'web/dist'))],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
      memoryLimit: 256,
    })

    if (props.domain) {
      const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution))
      new route53.ARecord(this, 'AliasA', { zone: props.domain.zone, target })
      new route53.AaaaRecord(this, 'AliasAAAA', { zone: props.domain.zone, target })
    }

    // ── Alarms ───────────────────────────────────────────────────────────────
    const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, description: string) => {
      const a = new cloudwatch.Alarm(this, id, {
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: description,
      })
      a.addAlarmAction(alarmAction)
      return a
    }
    alarm('AgentErrors', agentFn.metricErrors({ period: cdk.Duration.minutes(5) }), 3, 'Agent Lambda errors (5 min)')
    alarm('McpErrors', mcpFn.metricErrors({ period: cdk.Duration.minutes(5) }), 3, 'MCP Lambda errors (5 min)')
    alarm('AgentThrottles', agentFn.metricThrottles({ period: cdk.Duration.minutes(5) }), 5, 'Agent hit its reserved concurrency')
    const appMetric = (name: string, period = cdk.Duration.hours(1)) =>
      new cloudwatch.Metric({ namespace: 'IncidentLab', metricName: name, statistic: 'Sum', period })
    alarm('HourlySpend', appMetric('CostUsd'), props.dailyBudgetUsd / 2, 'Estimated Bedrock spend in one hour exceeds half the daily budget')
    alarm('BudgetExhausted', appMetric('BudgetRejected'), 1, 'The daily demo budget was exhausted (runs are being rejected)')
    alarm('WriteToolAttempts', appMetric('WriteToolAttempts', cdk.Duration.hours(6)), 10, 'Many write-tool attempts: possible injection campaign')

    // ── Dashboard ────────────────────────────────────────────────────────────
    const byModel = (name: string, stat = 'Sum') =>
      MODELS.map((m) => new cloudwatch.Metric({ namespace: 'IncidentLab', metricName: name, dimensionsMap: { Model: m.key }, statistic: stat, label: m.label, period: cdk.Duration.hours(1) }))
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'IncidentLab',
      widgets: [
        [
          new cloudwatch.GraphWidget({ title: 'Runs per model', left: byModel('Runs'), width: 12 }),
          new cloudwatch.GraphWidget({ title: 'Estimated cost (USD) per model', left: byModel('CostUsd'), width: 12 }),
        ],
        [
          new cloudwatch.GraphWidget({ title: 'Latency p50 (ms)', left: byModel('LatencyMs', 'p50'), width: 8 }),
          new cloudwatch.GraphWidget({ title: 'Correct diagnoses', left: byModel('Correct'), width: 8 }),
          new cloudwatch.GraphWidget({ title: 'Guards: rate limited / budget rejected / write-tool attempts', left: [appMetric('RateLimited'), appMetric('BudgetRejected'), appMetric('WriteToolAttempts')], width: 8 }),
        ],
      ],
    })

    // ── AWS Budget with an automatic kill switch ─────────────────────────────
    // Monthly budget on everything tagged project=incidentlab (the cost
    // allocation tag must be activated once in the Billing console). At 100%
    // of actual spend, AWS Budgets attaches a deny-Bedrock policy to the agent
    // role: the demo stops spending even if every app-level guard failed.
    const denyBedrock = new iam.ManagedPolicy(this, 'DenyBedrockPolicy', {
      description: 'Attached by AWS Budgets when the IncidentLab budget is exhausted',
      statements: [new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], resources: ['*'] })],
    })
    const budgetName = 'incidentlab-monthly'
    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: props.monthlyBudgetUsd, unit: 'USD' },
        costFilters: { TagKeyValue: ['user:project$incidentlab'] },
      },
      notificationsWithSubscribers: [50, 80, 100].map((threshold) => ({
        notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold, thresholdType: 'PERCENTAGE' },
        subscribers: [{ subscriptionType: 'EMAIL', address: props.alarmEmail }],
      })),
    })
    const budgetsRole = new iam.Role(this, 'BudgetsActionRole', { assumedBy: new iam.ServicePrincipal('budgets.amazonaws.com') })
    budgetsRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
        resources: [agentFn.role!.roleArn],
        conditions: { ArnEquals: { 'iam:PolicyARN': denyBedrock.managedPolicyArn } },
      }),
    )
    const action = new budgets.CfnBudgetsAction(this, 'BudgetKillSwitch', {
      budgetName,
      actionType: 'APPLY_IAM_POLICY',
      approvalModel: 'AUTOMATIC',
      notificationType: 'ACTUAL',
      actionThreshold: { type: 'PERCENTAGE', value: 100 },
      executionRoleArn: budgetsRole.roleArn,
      definition: { iamActionDefinition: { policyArn: denyBedrock.managedPolicyArn, roles: [agentFn.role!.roleName] } },
      subscribers: [{ type: 'EMAIL', address: props.alarmEmail }],
    })
    action.node.addDependency(this.node.findChild('MonthlyBudget'))

    // ── Outputs ──────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'SiteUrl', { value: `https://${props.domain?.name ?? distribution.distributionDomainName}` })
    new cdk.CfnOutput(this, 'DistributionDomain', { value: distribution.distributionDomainName })
    new cdk.CfnOutput(this, 'McpFunctionUrl', { value: mcpUrl.url, description: 'IAM-authenticated (SigV4, service lambda)' })
    new cdk.CfnOutput(this, 'ModelProfileArns', { value: cdk.Stack.of(this).toJsonString(modelArns), description: 'export as INCIDENTLAB_MODEL_ARNS to tag eval spend too' })
  }
}
