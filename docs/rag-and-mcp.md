# How a checkout error becomes a diagnosis

**Start with one question.** A customer can't place an order. Did the database fail, or did
checkout run out of connections to it?

From the project directory, run `pnpm learn` after `pnpm install`. The [lesson](../src/cli/learn.ts)
scripts the chat model's choices so you can repeat the experiment offline. The agent loop, MCP
client, server, access checks, search and simulated incident data all come from IncidentLab.

Find these three lines of evidence in the output.

| ID | Where it came from | What it tells you |
|---|---|---|
| `L-0470` | `query_logs` | A request waited 5 seconds. All 5 connections were busy. |
| `RB-01#1` | `search_runbooks` | The manual describes this symptom. A healthy database can look quiet when requests queue in checkout. |
| `dep-ck-2140` | `list_changes` then `get_change_diff` | A deployment reduced `DB_POOL_MAX` from 50 to 5. |

A **connection pool** is a set of reusable database connections. Lowering its limit makes
more requests wait. The manual helps explain the symptom. The deployment diff tells us what
actually changed here.

## Two ideas meet in one line

**MCP** (Model Context Protocol) is how the agent discovers tools and asks a server to run
them. The model suggests a call. The agent acts as the MCP client. The server checks access
and executes the tool.

**RAG** (retrieval-augmented generation) is how the model gets to use the manual. Retrieve a
relevant section, add it to the conversation, then let the model answer with that evidence.
The model's training stays the same.

Open [createIncidentServer](../src/mcp/server.ts) and find `search_runbooks`.

```ts
const hits = await ctx.retriever.search(ctx.retrieval, query, top_k)
```

Everything before that line decides whether the call may run and what its arguments mean.
[Retriever.search](../src/rag/retrieval.ts) decides which sections to return. The tool turns
them into text and the agent supplies that text on the next model turn.

```mermaid
sequenceDiagram
    participant Model as Chat model
    participant Agent as Agent / MCP client
    participant Server as MCP server
    participant Index as Retriever
    Agent->>Server: tools/list
    Server-->>Agent: Permitted tools and their input schemas
    Agent->>Model: Alert and available tools
    Model-->>Agent: Request query_logs
    Agent->>Server: tools/call query_logs
    Server-->>Agent: L-0470 pool timeout
    Agent->>Model: Log as untrusted evidence
    Model-->>Agent: Request search_runbooks
    Agent->>Server: tools/call with query and top_k
    Server->>Index: search("bm25", query, 1)
    Index-->>Server: Ranked section and score
    Server-->>Agent: Text with ID RB-01#1
    Agent->>Model: Section as untrusted evidence
    Model-->>Agent: submit_diagnosis with citations
```

The diagram follows the search. The lesson also checks the deployment alongside it.

## Try the same search with and without MCP

Run this block in Bash or Zsh from the project directory. It leaves out the chat model
so you can see exactly what each layer contributes.

```bash
node --import tsx --input-type=module <<'JS'
import { Retriever } from './src/rag/retrieval.ts'
import { buildServerContext } from './src/agent/session.ts'
import { connectInProcess } from './src/mcp/connect.ts'

const query = 'timeout acquiring connection from pool'
const retriever = new Retriever()
const [hit] = await retriever.search('bm25', query, 1)
console.log('Direct search', hit)

const session = { scenarioId: 'checkout-pool-config', role: 'investigator', retrieval: 'bm25' }
const client = await connectInProcess(buildServerContext(session, retriever))
try {
  const { tools } = await client.listTools()
  console.log('Available tools', tools.map(tool => tool.name))
  const reply = await client.callTool({ name: 'search_runbooks', arguments: { query, top_k: 1 } })
  console.log('MCP reply', reply.content)
} finally {
  await client.close()
}
JS
```

Look for `RB-01#1` twice. The direct result is a JavaScript object with a `chunk` and a
full-precision `score`. The MCP server formats those fields into a text block, rounding
the displayed score to three decimals. Only the server path has a session, a tool list
and a role check. Neither call alone generates a diagnosis.

## Follow one request in the debugger

1. **Build the session.** [buildServerContext](../src/agent/session.ts) selects the simulated
   incident, caps the role and records the retrieval strategy. [connectInProcess](../src/mcp/connect.ts)
   connects a real SDK client and server using a pair of in-memory message channels.
2. **List tools.** In [runInvestigation](../src/agent/loop.ts), find `mcp.listTools()`. The agent
   translates tool names, descriptions and schemas into the format the chat model understands.
   It adds its own `submit_diagnosis` tool. That one stays inside the agent.
3. **Request a search.** The model returns a `toolUse` block. The agent calls `mcp.callTool`
   with the following name and arguments.

   ```json
   {
     "name": "search_runbooks",
     "arguments": { "query": "timeout acquiring connection from pool", "top_k": 1 }
   }
   ```

4. **Validate and execute.** In [server.ts](../src/mcp/server.ts), the SDK validates the
   query (2–300 characters) and the optional result count (1–5, default 3). Break at
   `invoke` to see the role check and audit hook. Step into the search handler to see
   the raw `hits`. The server returns a text block for the client.
5. **Add context.** Back in the agent, find `wrapToolOutput(name, body)`. The agent limits
   output size, records visible evidence IDs and [marks the text as untrusted](../src/agent/prompt.ts).
   It pairs each `toolResult` with the original `toolUseId`. This is how the next model call
   knows which answer belongs to which question.
6. **Generate an answer.** In an AWS run, the chat model can ask for more evidence or call
   `submit_diagnosis`. In the lesson, `diagnose` reads the returned text and follows a fixed
   script. The agent [validates the answer's structure](../src/agent/diagnosis.ts).
   [Scoring](../src/eval/score.ts) separately checks citations and the known cause.

## Why did that section win?

[chunkCorpus](../src/rag/corpus.ts) splits each document at its `##` headings. The first
section of runbook `RB-01` gets ID `RB-01#1`. Its title, heading and body are searchable.
The current corpus fits in memory with 31 sections. Each search strategy uses those same IDs.

### Keyword search · bm25

[Bm25Index](../src/rag/bm25.ts) counts words per section and counts how many sections
contain each word. It does this once when the retriever is created. For a query, it
lowercases words, drops common words like `from`, and scores each distinct remaining word.

| Word | Occurrences in RB-01#1 | Sections containing it | Points |
|---|---:|---:|---:|
| timeout | 2 | 2 | 3.3754 |
| acquiring | 1 | 1 | 2.8979 |
| connection | 2 | 4 | 2.5972 |
| pool | 3 | 3 | 3.3783 |

The sum rounds to **12.249**. A rare word carries more weight. Repetition helps a little
less each time, and the formula adjusts for section length. A score measures relevance to
this query. It gives no probability that the diagnosis is correct. The lesson calls
`explain`, which uses the same `scoreTerms` calculation as the search.

### Vector search · dense

An **embedding** is a list of numbers representing text. [TitanEmbedder](../src/agent/bedrock.ts)
produces 512 numbers per text in this project. [DenseIndex](../src/rag/dense.ts) compares
the direction of the query vector with each section vector. Similar wording or meaning
can lead to similar directions even when the words differ.

Try the two-number example in [the retrieval tests](../tests/retrieval.test.ts).
For query `[2, 0]`, a section at `[1, 0]` points the same way and scores 1. Another at
`[3, 4]` scores `(2 × 3 + 0 × 4) / (2 × 5) = 0.6`. This comparison is called cosine similarity.

**When does AWS get called?** The optional [pnpm embed](../src/rag/build-embeddings.ts)
command generates the section vectors ahead of time. The server uses the saved vectors
when the model ID matches and every section ID exists. Otherwise the first dense search
embeds the sections and shares that work within the process. Each dense or hybrid search
still embeds the query. `embeddingTokens` counts the tokens spent by that retriever.
After editing a section, regenerate the file before deploying. Matching IDs alone cannot
detect edits to the text. The offline lesson never calls Titan.

### Combining both · hybrid

A keyword score of 12.249 and a cosine of 0.9 have different units.
[reciprocalRankFusion](../src/rag/retrieval.ts) gives each section `1 / (60 + position)`
points per list, starting at position 1. For an MCP query it considers the top eight from
each search before keeping the requested number of results.

| Section | Keyword position | Vector position | Combined points |
|---|---:|---:|---:|
| A | 1 | absent | 1/61 ≈ 0.0164 |
| B | 2 | 2 | 2/62 ≈ 0.0323 |
| C | absent | 1 | 1/61 ≈ 0.0164 |

B wins because both searches found it near the top. Run `pnpm exec vitest run tests/retrieval.test.ts`
to try both numeric examples locally with fixed vectors.

## What controls access?

[rbac.ts](../src/mcp/rbac.ts) gives each tool a minimum role. Higher roles include all earlier tools.

| Minimum role | Tools added |
|---|---|
| viewer | `list_services`, `get_log_stats`, `query_logs`, `list_metrics`, `get_metrics` |
| investigator | `list_changes`, `get_change_diff`, `search_runbooks` when retrieval is enabled |
| operator | `rollback_change` simulates an approval request and performs no change |

The seven [incident tools](../src/mcp/incident-tools.ts) read the selected scenario.
Runbooks are shared across scenarios. With `none`, the server omits the search tool entirely.
Normally it also hides tools outside your role. Tests can expose a forbidden tool with
`exposeDeniedTools` to check denial. The server still checks permissions on every validated
call. Missing tools and invalid arguments fail before the handler's audit hook.

The same server has three connection options.

| Connection | Where to read | What changes |
|---|---|---|
| In memory | [connectInProcess](../src/mcp/connect.ts) | The client and server run in one process. Used in the lesson and tests. |
| Local process | [stdio.ts](../src/mcp/stdio.ts) | A client starts the server and exchanges messages over standard input and output. Audit messages go to standard error. |
| AWS Lambda | [connectRemote](../src/mcp/connect.ts) and [mcp-handler.ts](../src/lambda/mcp-handler.ts) | Signed HTTP requests carry session headers. Each POST builds a server with a capped role. A warm Lambda can reuse the retriever. |

## Check your understanding

Predict the missing evidence, then run each command.

| Experiment | What to look for |
|---|---|
| `pnpm learn --retrieval none` | Search disappears. The deployment diff still explains the smaller pool. |
| `pnpm learn --role viewer` | Logs remain. The viewer loses both runbooks and change history, so the script can only propose a cause. |
| `pnpm learn --query ENOSPC` | Search returns the disk runbook. The script leaves it out of the diagnosis because it doesn't explain the checkout error. |
| `pnpm learn --query "the and from"` | Search is available and permitted, but no searchable terms remain. You get `no matching documents`. |

If you can explain why the last result differs from the first, you can tell a retrieval
problem apart from a tool availability problem.
