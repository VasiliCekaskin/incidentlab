#!/usr/bin/env bash
# One-time AWS setup for your own copy of IncidentLab. Run it once, as an
# administrator, from a clone of your repository. AWS CloudShell works: it has
# the AWS CLI and Node.js, and you are already signed in.
#
#   scripts/setup-aws.sh <github-owner>/<repository>
#
# It is safe to run again (for example after adding a model). It:
#   1. bootstraps CDK in eu-central-1 and us-east-1 where that is missing
#   2. deploys infra/setup/github-role.json: the GitHub OIDC provider (unless
#      the account has one) and the role GitHub Actions deploys with
#   3. activates the cost allocation tag `project`, so the monthly AWS Budget
#      and its kill switch can see this project's spend
# and prints what to set in GitHub. No access keys are created.
set -euo pipefail
cd "$(dirname "$0")/.."

REPO="${1:-}"
if [[ ! "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: scripts/setup-aws.sh <github-owner>/<repository>" >&2
  exit 1
fi
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
echo "AWS account $ACCOUNT, repository $REPO"

# ── 1. CDK bootstrap (an existing bootstrap is left alone) ───────────────────
for region in eu-central-1 us-east-1; do
  if aws cloudformation describe-stacks --stack-name CDKToolkit --region "$region" >/dev/null 2>&1; then
    echo "CDK already bootstrapped in $region"
  else
    echo "Bootstrapping CDK in $region"
    # From an empty directory, so the CDK CLI does not try to build this app.
    (cd "$(mktemp -d)" && npx -y aws-cdk@2 bootstrap "aws://$ACCOUNT/$region")
  fi
done

# ── 2. GitHub deploy role ────────────────────────────────────────────────────
CREATE_PROVIDER=true
if aws iam list-open-id-connect-providers --query 'OpenIDConnectProviderList[].Arn' --output text | grep -q 'token.actions.githubusercontent.com'; then
  # Keep it if an earlier run of this stack created it; otherwise it belongs to something else.
  if aws cloudformation describe-stack-resource --stack-name IncidentLabGitHub --logical-resource-id GitHubOidcProvider --region eu-central-1 >/dev/null 2>&1; then
    CREATE_PROVIDER=true
  else
    CREATE_PROVIDER=false
  fi
fi
aws cloudformation deploy \
  --region eu-central-1 \
  --stack-name IncidentLabGitHub \
  --template-file infra/setup/github-role.json \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides "GitHubRepo=$REPO" "CreateOidcProvider=$CREATE_PROVIDER" \
  --no-fail-on-empty-changeset
ROLE_ARN=$(aws cloudformation describe-stacks --stack-name IncidentLabGitHub --region eu-central-1 \
  --query "Stacks[0].Outputs[?OutputKey=='RoleArn'].OutputValue" --output text)

# ── 3. Cost allocation tag ───────────────────────────────────────────────────
if aws ce update-cost-allocation-tags-status --cost-allocation-tags-status TagKey=project,Status=Active >/dev/null 2>&1; then
  TAG_NOTE="Cost allocation tag 'project' is active."
else
  TAG_NOTE="Could not activate the cost allocation tag 'project' yet: AWS only lists a tag after it has seen it on a resource. Run this script again a day after the first deploy, or activate it under Billing → Cost allocation tags."
fi

cat <<EOF

Done. $TAG_NOTE

Now in GitHub ($REPO → Settings → Secrets and variables → Actions → Variables), or with the gh CLI:

  gh variable set AWS_ROLE_ARN --repo $REPO --body "$ROLE_ARN"
  gh variable set ALARM_EMAIL  --repo $REPO --body "you@example.com"     # budget and alarm mails
  gh variable set DOMAIN_NAME  --repo $REPO --body "demo.example.com"    # optional

Then run the Deploy workflow (Actions → Deploy → Run workflow). No secrets are needed.
EOF
