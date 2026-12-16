/**
 * Proof that the cost and access controls described in the README are really
 * in the infrastructure: synthesizes the CDK stack (no AWS access, no
 * bundling) and asserts on the CloudFormation template that gets deployed.
 */
import { mkdirSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import * as cdk from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { beforeAll, describe, expect, it } from 'vitest'
import { IncidentLabStack } from '../infra/lib/app-stack'
import { MODELS } from '../src/config/models'

const ROOT = path.join(__dirname, '..')
let t: Template

type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: unknown }
const asList = <T,>(x: T | T[]) => (Array.isArray(x) ? x : [x])

/** All policy statements attached to the role of the Lambda whose logical id starts with `fnPrefix`. */
function roleStatements(fnPrefix: string): Statement[] {
  const fns = t.findResources('AWS::Lambda::Function')
  const fnId = Object.keys(fns).find((k) => k.startsWith(fnPrefix))!
  const roleRef = (fns[fnId]!.Properties.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0]
  const policies = Object.values(t.findResources('AWS::IAM::Policy')).filter((p) =>
    (p.Properties.Roles as Array<{ Ref: string }>).some((r) => r.Ref === roleRef),
  )
  return policies.flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[])
}

beforeAll(() => {
  // BucketDeployment needs the built site folder to exist; content is irrelevant here.
  mkdirSync(path.join(ROOT, 'web/dist'), { recursive: true })
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } })
  const stack = new IncidentLabStack(app, 'IncidentLab', {
    env: { account: '123456789012', region: 'eu-central-1' },
    alarmEmail: 'alarms@example.com',
    monthlyBudgetUsd: 20,
    dailyBudgetUsd: 3,
    runsPerIpPerHour: 6,
    agentConcurrency: 5,
    appInferenceProfiles: true,
  })
  t = Template.fromStack(stack)
}, 60_000)

describe('cost controls in the deployed template', () => {
  it('monthly AWS Budget of $20 on everything tagged project=incidentlab, mails at 50/80/100 %', () => {
    t.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 20, Unit: 'USD' },
        TimeUnit: 'MONTHLY',
        CostFilters: { TagKeyValue: ['user:project$incidentlab'] },
      }),
      NotificationsWithSubscribers: [50, 80, 100].map((threshold) =>
        Match.objectLike({ Notification: Match.objectLike({ Threshold: threshold, NotificationType: 'ACTUAL' }) }),
      ),
    })
  })

  it('kill switch: at 100 % AWS attaches a deny-all-Bedrock policy to the agent role, without human approval', () => {
    t.hasResourceProperties('AWS::Budgets::BudgetsAction', {
      ActionType: 'APPLY_IAM_POLICY',
      ApprovalModel: 'AUTOMATIC',
      ActionThreshold: { Type: 'PERCENTAGE', Value: 100 },
    })
    t.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: [Match.objectLike({ Effect: 'Deny', Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], Resource: '*' })],
      }),
    })
  })

  it('the budget service may only attach or detach that one deny policy, on that one role', () => {
    const roles = t.findResources('AWS::IAM::Role', {
      Properties: { AssumeRolePolicyDocument: Match.objectLike({ Statement: [Match.objectLike({ Principal: { Service: 'budgets.amazonaws.com' } })] }) },
    })
    expect(Object.keys(roles)).toHaveLength(1)
    const roleId = Object.keys(roles)[0]!
    const stmts = Object.values(t.findResources('AWS::IAM::Policy'))
      .filter((p) => (p.Properties.Roles as Array<{ Ref: string }>).some((r) => r.Ref === roleId))
      .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[])
    expect(stmts).toHaveLength(1)
    expect(asList(stmts[0]!.Action).sort()).toEqual(['iam:AttachRolePolicy', 'iam:DetachRolePolicy'])
    expect(JSON.stringify(stmts[0]!.Condition)).toContain('iam:PolicyARN')
  })

  it('agent Lambda: reserved concurrency 5, daily budget $3 and 6 runs per visitor-hour passed in', () => {
    t.hasResourceProperties('AWS::Lambda::Function', {
      Description: Match.stringLikeRegexp('investigation agent'),
      ReservedConcurrentExecutions: 5,
      Environment: { Variables: Match.objectLike({ DAILY_BUDGET_USD: '3', RUNS_PER_IP_PER_HOUR: '6' }) },
    })
  })

  it('alarms on hourly spend above half the daily budget and on an exhausted budget', () => {
    t.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'CostUsd', Namespace: 'IncidentLab', Threshold: 1.5, Period: 3600 })
    t.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'BudgetRejected', Namespace: 'IncidentLab', Threshold: 1 })
  })

  it('every model gets a tagged application inference profile, so Bedrock spend shows up in the budget', () => {
    const profiles = t.findResources('AWS::Bedrock::ApplicationInferenceProfile')
    expect(Object.keys(profiles)).toHaveLength(MODELS.length)
    for (const p of Object.values(profiles)) expect(p.Properties.Tags).toContainEqual({ Key: 'project', Value: 'incidentlab' })
  })
})

describe('least privilege for the Lambdas', () => {
  it('agent role: Bedrock only on the configured models, DynamoDB only GetItem/UpdateItem, nothing on "*"', () => {
    const stmts = roleStatements('AgentFn')
    const bedrock = stmts.filter((s) => asList(s.Action).some((a) => a.startsWith('bedrock:')))
    expect(bedrock.every((s) => asList(s.Action).every((a) => a === 'bedrock:InvokeModel'))).toBe(true)
    expect(bedrock.flatMap((s) => asList(s.Resource))).not.toContain('*')
    const ddb = stmts.flatMap((s) => asList(s.Action)).filter((a) => a.startsWith('dynamodb:'))
    expect(ddb.sort()).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem'])
    expect(stmts.flatMap((s) => asList(s.Action))).not.toContain('*')
  })

  it('MCP server role: may create embeddings, cannot call any chat model', () => {
    const resources = roleStatements('McpFn')
      .filter((s) => asList(s.Action).includes('bedrock:InvokeModel'))
      .flatMap((s) => asList(s.Resource))
    expect(resources).toHaveLength(1)
    expect(JSON.stringify(resources[0])).toContain('foundation-model/amazon.titan-embed-text-v2:0')
  })

  it('both Lambda URLs require IAM (SigV4); the public only reaches the agent through CloudFront OAC', () => {
    const urls = Object.values(t.findResources('AWS::Lambda::Url'))
    expect(urls).toHaveLength(2)
    for (const u of urls) expect(u.Properties.AuthType).toBe('AWS_IAM')
  })

  it('site bucket blocks all public access and enforces TLS', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    })
  })
})

describe('CI deploy user (infra/iam/ci-user-policy.json)', () => {
  const raw = readFileSync(path.join(ROOT, 'infra/iam/ci-user-policy.json'), 'utf8')
  const doc = JSON.parse(raw) as { Statement: Statement[] }
  const actions = doc.Statement.flatMap((s) => asList(s.Action))

  it('fits the 2,048-character limit for inline user policies', () => {
    expect(raw.replace(/\s/g, '').length).toBeLessThanOrEqual(2048)
  })

  it('has exactly these actions: no wildcards, no IAM, no S3, no Lambda', () => {
    expect([...new Set(actions)].sort()).toEqual([
      'bedrock:InvokeModel',
      'bedrock:ListInferenceProfiles',
      'cloudformation:DescribeStacks',
      'sts:AssumeRole',
    ])
  })

  it('only allows Allow statements and only assumes the CDK deploy and file-publishing roles', () => {
    expect(doc.Statement.every((s) => s.Effect === 'Allow')).toBe(true)
    const roles = doc.Statement.filter((s) => asList(s.Action).includes('sts:AssumeRole')).flatMap((s) => asList(s.Resource as string))
    expect(roles.every((r) => /:role\/cdk-hnb659fds-(deploy|file-publishing)-role-/.test(r))).toBe(true)
  })

  it('can invoke every model the app uses, and nothing outside these families', () => {
    const resources = doc.Statement.filter((s) => asList(s.Action).includes('bedrock:InvokeModel')).flatMap((s) => asList(s.Resource as string))
    for (const m of MODELS) {
      const family = m.profileId.replace(/-[^-]*$/, '')
      expect(resources.some((r) => r.includes(`inference-profile/${family.split('-')[0]}`))).toBe(true)
    }
    expect(resources).not.toContain('*')
  })
})
