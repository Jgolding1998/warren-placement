# Placement decisions
- The hypervisor owns VM identity, group and placement. Each decision reads current host and VM inventory.
- Each mutation takes a conditional-write lease in strongly consistent Netlify Blobs. Concurrent function instances share the same lock, including during reset.
- Within the lock, remove every host running a group member, then choose the smallest VM count and break ties by host name.
- Explicit conflicts and malformed input are client errors. On uncertain writes, read inventory before attempting another start.
- The reset URL is restricted to Warren HTTPS, redirects are disabled, identifiers are validated and outbound calls have deadlines.
- With more time I would move the lease and pending-operation journal into a transactional scheduler and authenticate the public control plane.

