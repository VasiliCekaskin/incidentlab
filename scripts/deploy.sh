#!/usr/bin/env bash
# Deploys IncidentLab end to end. Used by CI (.github/workflows/deploy.yml) and
# locally (`pnpm run deploy`). Needs AWS credentials for an account prepared
# with scripts/setup-aws.sh, and a built site (pnpm verify / pnpm web:build).
#
#   1. Check that CDK is bootstrapped in eu-central-1 and us-east-1
#   2. With DOMAIN_NAME: IncidentLabDns, the Route 53 zone for the domain
#   3. IncidentLab (+ IncidentLabCert): with the custom domain if the NS
#      delegation resolves (or the certificate stack already exists), otherwise
#      on the CloudFront default domain. The domain is attached automatically
#      on the first run after the NS records are in place.
#
# Env: ALARM_EMAIL (required), DOMAIN_NAME (optional), USE_DOMAIN=true|false
# forces the domain decision.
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

DOMAIN="${DOMAIN_NAME:-}"
if [ -z "${ALARM_EMAIL:-}" ]; then
  echo "ALARM_EMAIL is not set (GitHub variable ALARM_EMAIL): budget and alarm mails need an address." >&2
  exit 1
fi
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export CDK_DEFAULT_ACCOUNT="$ACCOUNT" CDK_DEFAULT_REGION=eu-central-1
CTX=(-c "alarmEmail=$ALARM_EMAIL" -c "domainName=$DOMAIN")

# ── 1. Bootstrap (done once by scripts/setup-aws.sh, with admin rights) ──────
for region in eu-central-1 us-east-1; do
  if ! aws cloudformation describe-stacks --stack-name CDKToolkit --region "$region" >/dev/null 2>&1; then
    echo "CDK is not bootstrapped in $region. Run scripts/setup-aws.sh once as an administrator (README → Deploy your own copy)." >&2
    exit 1
  fi
done

# A domain that is already live is never detached: the zone's exports are then
# in use by the certificate and app stacks, so they must stay in the template.
DOMAIN_LIVE=false
if aws cloudformation describe-stacks --stack-name IncidentLabCert --region us-east-1 >/dev/null 2>&1; then
  DOMAIN_LIVE=true
fi
if [ -z "$DOMAIN" ] && [ "$DOMAIN_LIVE" = true ]; then
  echo "This account serves IncidentLab on a custom domain, but DOMAIN_NAME is not set. Set the GitHub variable DOMAIN_NAME to that domain; deploying without it would detach the domain." >&2
  exit 1
fi

USE_DOMAIN="${USE_DOMAIN:-}"
if [ -n "$DOMAIN" ]; then
  # ── 2. DNS zone ────────────────────────────────────────────────────────────
  npx cdk deploy IncidentLabDns --exclusively --require-approval never -c "useDomain=$DOMAIN_LIVE" "${CTX[@]}"
  NAME_SERVERS=$(output IncidentLabDns us-east-1 NameServers)

  # ── 3. Domain on or off? ───────────────────────────────────────────────────
  if [ -z "$USE_DOMAIN" ]; then
    USE_DOMAIN=$DOMAIN_LIVE
    if [ "$USE_DOMAIN" = false ] && node scripts/ns-delegated.mjs "$DOMAIN" "$NAME_SERVERS"; then
      USE_DOMAIN=true
    fi
  fi
else
  USE_DOMAIN=false
fi
echo "domain=${DOMAIN:-none} useDomain=$USE_DOMAIN"

# ── 4. Certificate (if domain) and app ───────────────────────────────────────
npx cdk deploy --all --require-approval never -c "useDomain=$USE_DOMAIN" "${CTX[@]}"

SITE=$(output IncidentLab eu-central-1 SiteUrl)
say "## IncidentLab deployed"
say ""
say "Site: $SITE"
if [ -n "$DOMAIN" ] && [ "$USE_DOMAIN" != "true" ]; then
  say ""
  say "### Custom domain not attached yet"
  say "$DOMAIN is not delegated to the Route 53 zone. Where the parent domain is hosted, add"
  say "one **NS record** with host \`${DOMAIN%%.*}\` for each of these values, then run the pipeline again:"
  say ""
  for ns in $NAME_SERVERS; do say "- \`$ns\`"; done
  say ""
  say "Check with: \`dig NS $DOMAIN +short\`"
fi
