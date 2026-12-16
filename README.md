# IncidentLab

AI-assisted root-cause analysis for simulated production incidents.
Live demo: **https://incidentlab.cekask.in**

An agent on **Amazon Bedrock** investigates outages in "LabShop", a fictional online shop. It reads logs,
metrics and the change history through its own **MCP server** and searches runbooks and postmortems with
**RAG**. Each run is scored against a known ground truth, so models and retrieval strategies can be
compared on quality, latency and cost. The whole thing runs serverless on AWS and is provisioned with
**AWS CDK**.

```
Browser ──HTTPS──▶ CloudFront ──/api/* (OAC, SigV4)──▶ Agent Lambda ──Converse──▶ Bedrock (EU profiles)
                     │ static site (S3, OAC)              │  MCP client, SigV4
                     ▼                                    ▼
                    S3                           MCP server Lambda (IAM-only URL, RBAC, audit)
                                                          │
                                        scenario data · runbooks (BM25 / Titan / hybrid)
Guards: DynamoDB (budget reservations, hashed rate limits) · AWS Budget + kill-switch action · alarms
```

## Follow one investigation offline

After `pnpm install`, run **`pnpm learn`**. A scripted chat model uses the real agent loop, MCP
server and keyword search. Follow one checkout error from the log to a runbook section and a
deployment diff. The command needs no AWS credentials.

[Walk through MCP and RAG in the code](docs/rag-and-mcp.md) to see why the section ranked
first. Then try `pnpm learn --retrieval none` and `pnpm learn --role viewer` to see which
evidence disappears in each case.

## What is in here

| Path | What |
|---|---|
| `src/scenarios/` | 7 incident scenarios, generated deterministically from seeds (logs, per-minute metrics, deploys/config/flags, ground truth, red herrings) |
| `src/mcp/` | MCP server (9 tools), role model (`viewer` < `investigator` < `operator`), connectors: in-process, stdio, remote with SigV4 |
| `src/rag/` | Runbook corpus, BM25, Titan V2 dense retrieval, hybrid (RRF) |
| `src/agent/` | Bedrock Converse tool loop with guard rails, structured diagnosis schema, scripted model for tests |
| `src/eval/` | Eval harness, rule-based scoring, prompt-injection suite, aggregation |
| `src/lambda/` | Agent handler (SSE streaming, rate limit, budget reservation, EMF metrics) and MCP handler |
| `infra/` | CDK app: DNS, certificate, site, Lambdas, DynamoDB, Bedrock application inference profiles, budget + action, alarms, dashboard |
| `web/` | Static React site (Vite) |
| `tests/` | Vitest: data integrity, RBAC, retrieval, agent guards, scoring, both Lambda handlers |

## Commands

```bash
pnpm install
pnpm verify                 # typecheck (3 projects) + tests + web build

# With AWS credentials (aws login), region eu-central-1:
pnpm models:check           # configured Bedrock profiles exist and answer
pnpm embed                  # precompute Titan embeddings into src/rag/embeddings.json
pnpm agent --scenario checkout-pool-config --model nova-lite --retrieval hybrid
pnpm eval --models nova-lite,nova-pro,claude-haiku-4.5 --retrieval all            # quality matrix
pnpm eval --models all --retrieval hybrid --injections-only                       # security suite
pnpm dev:api & pnpm web:dev # full UI locally against Bedrock (no budget tables)

# MCP server for your own client (e.g. Claude Code):
claude mcp add incidentlab -- npx tsx "$PWD/src/mcp/stdio.ts" --scenario worker-disk-full
```

`pnpm eval` stops when it has spent `--max-cost` (default $10). Results go to `eval/results/*.json`;
`pnpm web:build` merges them (the newest run per combination wins) into the site.

## Deploy (same AWS account as TrackDemos, separate stacks)

Deployment runs in GitHub Actions. The only secrets are the AWS keys, under the same names rdms uses.

| Workflow | Trigger | What it does |
|---|---|---|
| `ci.yml` | pull request | typecheck, tests, site build, CDK synth (no AWS access) |
| `deploy.yml` | push to `main`, manual | model check, embeddings, `pnpm verify`, then `scripts/deploy.sh` |
| `eval.yml` | manual (inputs: models, strategies, repeats, `max_cost`) | runs the eval against Bedrock, commits `eval/results/*.json`, redeploys |

`scripts/deploy.sh` bootstraps CDK only where it is missing, deploys the Route 53 zone, then deploys
the app. The custom domain is attached **only once the NS delegation resolves**. Until then the site
runs on its CloudFront URL, and the run summary lists the NS records to add. Once the certificate
stack exists, the domain is never detached again.

First run:

1. GitHub repo → Settings → Secrets and variables → Actions → **Secrets**: `MY_AWS_ACCESS_KEY`,
   `MY_AWS_SECRET_KEY` (an IAM user with only the policy in `infra/iam/ci-user-policy.json`, pasted as its inline policy. IAM allows 2,048 characters there without whitespace and the file uses about 2,000, so for more models make it a customer managed policy (limit 6,144). It can assume the
   CDK bootstrap roles, read the stack outputs and call the project's Bedrock models). Optional
   **variable** `ALARM_EMAIL` overrides `alarmEmail` from `cdk.json`.
2. Bedrock: Anthropic models need the one-time use-case form (Bedrock console → Model catalog → any
   Claude model). The deploy run's summary shows which models answer (`pnpm models:check`). It does
   not block the deploy. If an ID is missing, update `src/config/models.ts`, and check the prices
   there against the [pricing page](https://aws.amazon.com/bedrock/pricing/).
3. Push to `main` (or run **Deploy** manually). The run summary shows the CloudFront URL and the
   4 name servers.
4. Namecheap (cekask.in → Advanced DNS): add 4 **NS records**, host `incidentlab`, one per name
   server. Run **Deploy** again once `dig NS incidentlab.cekask.in +short` shows them. That run adds
   the certificate and the alias records.
5. Confirm the SNS subscription e-mail (alarms) sent to `alarmEmail`.
6. Billing console → Cost allocation tags → activate **`project`**. Until it is active, the monthly
   AWS Budget (and its kill switch) cannot see this project's spend. The per-day app budget works
   regardless.
7. Run **Evaluate** to publish real numbers on the site.

Locally the same deploy is `pnpm run deploy` (with `aws login` credentials). Note `pnpm deploy`
without `run` is a built-in pnpm command.

Settings live in `cdk.json` → `context` (`dailyBudgetUsd`, `monthlyBudgetUsd`, `runsPerIpPerHour`,
`agentConcurrency`, `alarmEmail`, `appInferenceProfiles`). `agentConcurrency` reserves Lambda
concurrency. Set it to 0 if the account's concurrency limit is low.

**Running cost when idle:** roughly $1/month (Route 53 zone, Secrets Manager secret; alarms, the
dashboard and two budgets mostly fall within free tiers). Model usage is capped by the daily budget
(default $3/day).

## Guard rails (where each one lives)

- **RBAC**: `src/mcp/rbac.ts`. The server lists only the tools a role is granted, re-checks each call
  and audits it; `MAX_ROLE` caps any requested role (the deployed MCP Lambda caps at `investigator`).
- **Agent limits**: `src/config/limits.ts` and `src/agent/loop.ts`. These cover `maxTokens` per call, run
  token budgets, turns, tool calls per turn, tool-output truncation, the wall clock, a forced final
  diagnosis, schema validation, and write tools that are never executed.
- **Prompt injection**: tool output is wrapped as untrusted and wrapper escapes are neutralised
  (`src/agent/prompt.ts`). Test cases are in `src/eval/injections.ts`, and visitors can plant their own text.
- **Spend**: worst-case reservation against a daily DynamoDB budget (`src/lambda/guards.ts`), plus an
  AWS Budget with an automatic deny-Bedrock action, reserved concurrency and an hourly spend alarm (`infra/lib/app-stack.ts`).
- **Abuse**: per-visitor hourly limit keyed by a salted IP hash with TTL, GET-only API, strict input
  validation, and Lambda URLs callable only with SigV4.

## Honest limits

- The scenarios are hand-designed, and 7 of them are few: one answer moves accuracy by 14 points.
  Use `--repeat` to measure variance across runs.
- Cost figures are estimates from token counts × the list prices in `src/config/models.ts`; billing is the
  source of truth.
- Scoring is rule-based (service + category + cited evidence). It does not judge the quality of the
  written summary.
