#!/usr/bin/env node
/**
 * IncidentLab on AWS. Runs in any account set up with scripts/setup-aws.sh.
 *
 *   IncidentLabDns   (us-east-1)    Route 53 hosted zone for the custom domain
 *                                   (only with domainName; delegated by NS records)
 *   IncidentLabCert  (us-east-1)    ACM certificate for CloudFront (only with useDomain)
 *   IncidentLab      (eu-central-1) site, agent + MCP Lambdas, DynamoDB,
 *                                   Bedrock inference profiles, budgets, alarms
 *
 * Context (scripts/deploy.sh passes these from the GitHub variables):
 *   alarmEmail  required: budget and alarm mails
 *   domainName  optional: without it the site runs on its CloudFront URL
 *   useDomain   true|false (default false) attaches the custom domain.
 * The certificate can only validate once the NS delegation resolves, so
 * scripts/deploy.sh (used by CI) turns it on automatically when it does; until
 * then the site runs on the CloudFront default domain.
 */
import * as cdk from 'aws-cdk-lib'
import { DnsStack } from '../lib/dns-stack'
import { CertStack } from '../lib/cert-stack'
import { IncidentLabStack } from '../lib/app-stack'

const app = new cdk.App()
const account = process.env.CDK_DEFAULT_ACCOUNT
const region = process.env.CDK_DEFAULT_REGION === 'us-east-1' ? 'eu-central-1' : (process.env.CDK_DEFAULT_REGION ?? 'eu-central-1')
const ctx = <T>(k: string) => app.node.tryGetContext(k) as T
const domainName = (ctx<string>('domainName') ?? '').trim()
const alarmEmail = (ctx<string>('alarmEmail') ?? '').trim()
if (!alarmEmail) throw new Error('alarmEmail is required: set the GitHub variable ALARM_EMAIL (or pass -c alarmEmail=you@example.com)')

cdk.Tags.of(app).add('project', 'incidentlab')

const useDomain = Boolean(domainName) && String(ctx('useDomain') ?? 'false') === 'true'

const dns = domainName ? new DnsStack(app, 'IncidentLabDns', { env: { account, region: 'us-east-1' }, domainName, crossRegionReferences: true }) : undefined
const cert = useDomain && dns
  ? new CertStack(app, 'IncidentLabCert', { env: { account, region: 'us-east-1' }, zone: dns.zone, domainName, crossRegionReferences: true })
  : undefined
const main = new IncidentLabStack(app, 'IncidentLab', {
  env: { account, region },
  crossRegionReferences: true,
  domain: cert && dns ? { name: domainName, zone: dns.zone, certificate: cert.certificate } : undefined,
  alarmEmail,
  monthlyBudgetUsd: Number(ctx('monthlyBudgetUsd')),
  dailyBudgetUsd: Number(ctx('dailyBudgetUsd')),
  runsPerIpPerHour: Number(ctx('runsPerIpPerHour')),
  agentConcurrency: Number(ctx('agentConcurrency')),
  appInferenceProfiles: String(ctx('appInferenceProfiles')) !== 'false',
})
if (cert && dns) {
  cert.addStackDependency(dns)
  main.addStackDependency(cert)
}
