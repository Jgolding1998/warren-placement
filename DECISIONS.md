# Placement decisions
- Warren owns the running VMs. A reset replaces the cluster pointer and clears its journal in one strongly consistent Netlify Blobs write.
- All mutations share a compare-and-swap lease. We publish the write journal when releasing the lease, and a stale worker cannot release its successor's lock.
- Inventory has an as-of timestamp. Overlay newer acknowledged creates and deletes so a stale read cannot place two replicas together.
- Exclude draining, full and same-group hosts, then order by VM count and host name. Recheck inventory after ambiguous writes; a confirmed duplicate on the attempted host can recover a lost acknowledgement.
- Retries share an 8.5-second operation deadline. An unresolved start temporarily reserves its host while subsequent inventory still predates that start.
- Reset accepts only the Warren HTTPS hypervisor path. Redirects are disabled, request bodies are capped, and incident samples are bounded and private.
- With more time I would add upstream fencing and idempotency keys to close the crash window between a remote write and its journal entry, plus authenticated callers and per-tenant state.
