#!/usr/bin/env bash
# Deploys IncidentLab end to end. Used by CI (.github/workflows/deploy.yml) and
# locally (`pnpm run deploy`). Needs AWS credentials for the rdms account and a
# built site (pnpm verify / pnpm web:build).
#
#   1. CDK bootstrap in eu-central-1 and us-east-1, only if missing
#   2. IncidentLabDns: the Route 53 zone for the subdomain
#   3. IncidentLab (+ IncidentLabCert): with the custom domain if the NS
#      delegation resolves (or the certificate stack already exists), otherwise
#      on the CloudFront default domain. The domain is attached automatically
#      on the first run after the NS records are in place.
#
# Env: USE_DOMAIN=true|false forces the decision; ALARM_EMAIL overrides the
# alarm/budget e-mail from cdk.json.
set -euo pipefail
cd "$(dirname "$0")/.."

say() {
  echo "$*"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$*" >> "$GITHUB_STEP_SUMMARY"; fi
}
output() { # stack region key
  aws cloudformation describe-stacks --stack-name "$1" --region "$2" \
    --query "Stacks[0].Outputs[?OutputKey=='$3'].OutputValue" --output text
}

DOMAIN=$(node -p "require('./cdk.json').context.domainName")
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export CDK_DEFAULT_ACCOUNT="$ACCOUNT" CDK_DEFAULT_REGION=eu-central-1
CTX=()
if [ -n "${ALARM_EMAIL:-}" ]; then CTX+=(-c "alarmEmail=$ALARM_EMAIL"); fi

# ── 1. Bootstrap (rdms already bootstrapped both regions; this only fills gaps)
for region in eu-central-1 us-east-1; do
  if ! aws cloudformation describe-stacks --stack-name CDKToolkit --region "$region" >/dev/null 2>&1; then
    echo "Bootstrapping CDK in $region"
    npx cdk bootstrap "aws://$ACCOUNT/$region"
  fi
done

# A domain that is already live is never detached: the zone's exports are then
# in use by the certificate and app stacks, so they must stay in the template.
DOMAIN_LIVE=false
if aws cloudformation describe-stacks --stack-name IncidentLabCert --region us-east-1 >/dev/null 2>&1; then
  DOMAIN_LIVE=true
fi

# ── 2. DNS zone ──────────────────────────────────────────────────────────────
npx cdk deploy IncidentLabDns --exclusively --require-approval never -c "useDomain=$DOMAIN_LIVE" ${CTX[@]+"${CTX[@]}"}
NAME_SERVERS=$(output IncidentLabDns us-east-1 NameServers)

# ── 3. Domain on or off? ─────────────────────────────────────────────────────
if [ -z "${USE_DOMAIN:-}" ]; then
  USE_DOMAIN=$DOMAIN_LIVE
  if [ "$USE_DOMAIN" = false ] && node scripts/ns-delegated.mjs "$DOMAIN" "$NAME_SERVERS"; then
    USE_DOMAIN=true
  fi
fi
echo "useDomain=$USE_DOMAIN"

# ── 4. Certificate (if domain) and app ───────────────────────────────────────
npx cdk deploy --all --require-approval never -c "useDomain=$USE_DOMAIN" ${CTX[@]+"${CTX[@]}"}

SITE=$(output IncidentLab eu-central-1 SiteUrl)
say "## IncidentLab deployed"
say ""
say "Site: $SITE"
if [ "$USE_DOMAIN" != "true" ]; then
  say ""
  say "### Custom domain not attached yet"
  say "$DOMAIN is not delegated to the Route 53 zone. At Namecheap (cekask.in → Advanced DNS) add"
  say "one **NS record** with host \`${DOMAIN%%.*}\` for each of these values, then run the pipeline again:"
  say ""
  for ns in $NAME_SERVERS; do say "- \`$ns\`"; done
  say ""
  say "Check with: \`dig NS $DOMAIN +short\`"
fi
