# Key rotated (401)

Monash can rotate the Azure OpenAI key without notice. The 1Password item
does not follow it, so Codex keeps sending the old key. Every value below
prints a status code or nothing; no key reaches output.

Fill the placeholders from `scripts/foundry/config.json`:

- `RESOURCE` and `RESOURCE_GROUP`: the `gpt` entry in `inventory.resources`.
- `SUBSCRIPTION`: the top-level `subscription`.
- `ENDPOINT`: the scheme and host of `codex.base_url`.

## Symptom

Every Codex call on the Monash route fails, including each Sol worker run
(`monash-worker run`). The log ends with `Reconnecting 5/5`, then
`401 Unauthorized: Access denied due to invalid subscription key or wrong API
endpoint` from the GPT resource's host. A 401 is the key; it is neither the
safety filter nor a quota.

## Diagnose

1. Custody: `~/code/dotfiles/bin/with-one-password-token check` reports
   `status: ok`.
2. The stored key against Azure:

   ```sh
   ~/code/dotfiles/bin/with-one-password-token inject AZURE_OPENAI_API_KEY "op://API Credentials/AZURE_OPENAI_API_KEY_MONASH/credential" -- /bin/sh -c 'printf "header = \"api-key: %s\"\n" "$AZURE_OPENAI_API_KEY" | curl -s -o /dev/null -w "%{http_code}\n" -K - "ENDPOINT/openai/models?api-version=2024-10-21"'
   ```

   `401` means the stored key is stale.
3. The live key, unprinted:

   ```sh
   az cognitiveservices account keys list --name RESOURCE --resource-group RESOURCE_GROUP --subscription SUBSCRIPTION --query key1 -o tsv | tr -d '\n' | /bin/sh -c 'AZURE_OPENAI_API_KEY=$(cat); [ -n "$AZURE_OPENAI_API_KEY" ] || { echo "no key from az"; exit 1; }; printf "header = \"api-key: %s\"\n" "$AZURE_OPENAI_API_KEY" | curl -s -o /dev/null -w "%{http_code}\n" -K - "ENDPOINT/openai/models?api-version=2024-10-21"'
   ```

   `200` here, beside `401` from step 2, confirms a rotation. On
   `no key from az`, or an `az` sign-in error, Nathan runs `az login` with the `tenant` from
   `config.json` and keeps the default subscription.

## Fix (Nathan)

The key passes only through Nathan's clipboard and 1Password. An agent hands
these two steps to Nathan and waits.

1. Copy key1 to the clipboard; this prints nothing:

   ```sh
   az cognitiveservices account keys list --name RESOURCE --resource-group RESOURCE_GROUP --subscription SUBSCRIPTION --query key1 -o tsv | tr -d '\n' | pbcopy
   ```

2. In 1Password, open `API Credentials`, then `AZURE_OPENAI_API_KEY_MONASH`,
   then Edit. Paste into the `credential` field and save.

## Verify

1. Rerun diagnose step 2. It prints `200`.
2. Run one tiny Sol turn:

   ```sh
   d="$(mktemp -d)" && (cd "$d" && CODEX_HOME=$HOME/.codex-monash-sol codex exec --profile monash-sol --skip-git-repo-check --sandbox read-only "Reply with exactly: ok"); rm -rf "$d"
   ```

   It replies `ok`. Then tell every coordinator holding Sol reviews to release
   them.
