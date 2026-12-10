# Deploy the testimonies backend

One Worker, one KV namespace, three secrets. Nothing here touches zakvoice.com until the
site is pointed at it.

1. Create the KV namespace and paste its id into `wrangler.toml`:
   `npx wrangler kv namespace create TST`

2. Set the secrets (long random strings):
   `npx wrangler secret put ADMIN_KEY`     # the moderation page key
   `npx wrangler secret put SIGN_SECRET`   # signs the one-tap approve/reject links

3. Deploy:
   `npx wrangler deploy`

4. Check:
   `curl https://zakvoice-testimony.zakstudio.workers.dev/health`  -> {"ok":true}
   `curl https://zakvoice-testimony.zakstudio.workers.dev/approved` -> {"ok":true,"items":[]}

5. Moderation page: https://zakvoice-testimony.zakstudio.workers.dev/moderate?key=<ADMIN_KEY>
   (that first visit sets a 30-day cookie, then /moderate alone works)

Same thing through the Cloudflare API instead of wrangler:
   PUT /accounts/{account_id}/storage/kv/namespaces   {"title":"TST"}
   PUT /accounts/{account_id}/workers/scripts/zakvoice-testimony   (multipart: metadata + module)
   PUT /accounts/{account_id}/workers/scripts/zakvoice-testimony/secrets
   PUT /accounts/{account_id}/workers/scripts/zakvoice-testimony/subdomain

Optional, to move it onto the site's own domain later:
   route zakvoice.com/api/* -> this Worker (zone is already on Cloudflare)
