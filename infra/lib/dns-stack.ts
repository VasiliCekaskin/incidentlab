import * as cdk from 'aws-cdk-lib'
import * as route53 from 'aws-cdk-lib/aws-route53'
import type { Construct } from 'constructs'

/**
 * The custom domain gets its own Route 53 zone, delegated from wherever the
 * parent domain is hosted with NS records. Everything below it (certificate
 * validation, alias records) is then managed by CDK.
 */
export class DnsStack extends cdk.Stack {
  readonly zone: route53.PublicHostedZone
  constructor(scope: Construct, id: string, props: cdk.StackProps & { domainName: string }) {
    super(scope, id, props)
    this.zone = new route53.PublicHostedZone(this, 'Zone', { zoneName: props.domainName })
    this.zone.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN)
    new cdk.CfnOutput(this, 'NameServers', {
      value: cdk.Fn.join(' ', this.zone.hostedZoneNameServers!),
      description: `Add these as NS records for "${props.domainName.split('.')[0]}" at the registrar of the parent domain`,
    })
  }
}
