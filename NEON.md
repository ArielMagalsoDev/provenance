# Provenance on Neon

The application uses PostgreSQL 17 and pgvector on Neon in Singapore. Local ONNX inference uses [Xenova/gte-small](https://huggingface.co/Xenova/gte-small), the quantized export of [thenlper/gte-small](https://huggingface.co/thenlper/gte-small). Embeddings are 384-dimensional normalized mean-pooled vectors. The process caches up to 256 embedding promises using text digests. Changing the model requires re-embedding the corpus.

## Setup

Use Node 24 and npm ci. Set DATABASE_URL in a server-only environment and configure the OpenAI credentials and usage caps. Never expose this URL in a browser. Install the SQL schema with npm run migrate. Run npm run ingest once, then npm run verify:neon on a clean test database. Production builds apply unapplied numbered SQL files transactionally, verify migration checksums and run npm run usage. Avoid editing an applied migration. Add a new SQL file instead.

## Monitoring

Set AGENTOPS_ENDPOINT to the collector /v1/events URL, AGENTOPS_ENABLED=true and AGENTOPS_WRITE_KEY to the Provenance writer. AGENTOPS_RELEASE is optional. The dashboard receives cache status, step latency, retrieval counts, estimated spend and verification outcomes. A rejected grounding check is a signal of an unsupported answer, not a measured hallucination rate. Cost estimates come from measured token counts and a price table, and exclude provider billing adjustments.

## Free plan

The project has a 0.25 CU compute ceiling. Keep idle suspension enabled and avoid continuous polling. Inspect storage with npm run usage and the capacity_samples table. Storage warnings start at 80%. The first request each day samples database size and prunes stale rate-limit rows, cached responses and expired workspace content. Neon Console shows actual compute and transfer usage. Free-plan exhaustion can interrupt service. OpenAI and Vercel have independent usage and billing.

## Verification

The retrieval check runs 45 queries, checks workspace isolation, validates cache and rate-limit operations and reports expected evidence recall. The original npm run evals suite also calls OpenAI and can incur usage charges. Treat the committed historical scorecard as a prior release result until that full suite is rerun.

Production uses the grounded-rag Vercel project. Keep .env files, Vercel metadata, database credentials and migration exports outside Git. Build new releases from this branch to retain Neon and AgentOps support.

