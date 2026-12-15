import * as cdk from 'aws-cdk-lib'
import * as acm from 'aws-cdk-lib/aws-certificatemanager'
import type * as route53 from 'aws-cdk-lib/aws-route53'
import type { Construct } from 'constructs'

/** CloudFront needs its certificate in us-east-1. Requires the NS delegation. */
export class CertStack extends cdk.Stack {
  readonly certificate: acm.Certificate
  constructor(scope: Construct, id: string, props: cdk.StackProps & { domainName: string; zone: route53.IHostedZone }) {
    super(scope, id, props)
    this.certificate = new acm.Certificate(this, 'Certificate', {
      domainName: props.domainName,
      validation: acm.CertificateValidation.fromDns(props.zone),
    })
  }
}
