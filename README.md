# Warren placement service

A small VM scheduler for Warren's engineering challenge. The goal is to keep replicas apart even if a recent start is missing from the hypervisor's inventory. The service uses the hypervisor as its source of truth and records just enough information to bridge those delayed reads.

## Run locally

Use Node.js 22 or later. Install the locked dependencies with `npm ci`, then run `npm test`. The tests use an in-memory hypervisor and make no external requests.

## Deploy

Commit the checkout, link it to a Netlify site, and run `netlify deploy --prod`. The build embeds the Git revision. The public `GET /version` endpoint returns that SHA. Netlify supplies the runtime credentials for the private control-state store.

| Endpoint | Successful result |
| --- | --- |
| `POST /reset` with `{"hypervisor":"<Warren cluster URL>"}` | 204, cluster selected |
| `POST /vms` with `{"id":"app-1","group":"web"}` | 201 with the id, group and host |
| `GET /vms/:id` | 200 with the current placement |
| `DELETE /vms/:id` | 204 after stopping the VM |

See [DECISIONS.md](DECISIONS.md) for concurrency, retry and trust-boundary decisions.
