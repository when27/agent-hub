# Local semantic search

On an installed copy, choose **Include meaning search** in the browser manager, or run
`~/.agent-hub/bin/agent-hub install --embeddings`. The launcher's private Node.js is already Node 24, and the model
is placed under `~/.agent-hub/app/local/models/`.

For a developer checkout, use Node 24 for the SQLite project index. From the Agent Hub directory, run these commands
once per installation.

```sh
npm ci
npm run setup:embeddings
node --test src/local-embeddings.test.js
```

The setup command downloads the [quantized MiniLM model and tokenizer](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9) and verifies all three SHA-256 checksums. Running it again reuses verified files. An offline machine can use a copy of the verified model directory (`~/.agent-hub/app/local/models/minilm-751bff37/` for an installed copy, or `local/models/minilm-751bff37/` for a developer checkout) from another installation. Keep the model directory out of version control.

All projects on this installation share one set of weights. Project vectors live in separate databases. Only enable embeddings on projects where you want a local semantic index. Treat the database as private project data even though it contains derived vectors.

The CPU runtime loads on demand. Each input uses up to 256 tokens. The hub mean-pools the token vectors, excludes padding and normalizes the resulting 384 numbers for cosine similarity. MiniLM is a general English model. Use symbol lookup for exact identifiers and semantic search for concepts described in ordinary language.

If setup or verification fails, check the network and available disk space, then rerun `npm run setup:embeddings`. The runtime never downloads models or sends source text to a remote inference API.
