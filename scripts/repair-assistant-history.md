# Assistant history recovery for incident 203

This one-time tool rejoins exactly one archived period and the immediately following period of the same Assistant. It requires the trusted pre-update snapshot, including the serving instance, and proof of its clean retirement. It rejects a different workspace, role incarnation, identity, additional rotation or archive. Never manufacture evidence or edit the archive to fit.

## Rehearsal

Use a private directory on a protected volume, mode 0700, with umask 077. Build this checkout with npm run build. Use absolute canonical paths. ROOT is the Fleet data directory itself. BEFORE is a separate, verified pre-update Fleet tree from the protected host backup. Include the corresponding workspace device database at BEFORE/web/workspace-devices.db. Use consistent SQLite snapshots. Keep the two trees separate. These contain private messages, device and identity material.

    node scripts/repair-assistant-history.mjs --dry-run "$ROOT" "$BEFORE"

Review the period counts and pair digest. The digest identifies the periods. Messages received later are included at application time. Rehearse on an isolated copy before proposing any host operation.

## Approved offline window only

1. Obtain explicit approval for the specific host, pair, downtime and compatible release. Prevent automatic starts and concurrent writers. Stop the web service and gracefully release Assistant. Verify RELEASED and absence of control sockets. Do not start a successor yet.
2. Take a verified, complete offline backup including SQLite, attachments, runtime, proofs, intent journals, statuses and configuration. Ensure space for an additional database copy and private repair journal. Recheck the preview and pair.
3. With services still stopped, run the following command using the reviewed digest.

       node scripts/repair-assistant-history.mjs --offline "$ROOT" "$BEFORE" "$PAIR"

4. On interruption keep services stopped. The database receipt and protected manifest under assistant-chat/repair-203 allow the same offline command to resume. Never delete repair-203.pending or modify the receipt by hand. A conflict or failed verification requires investigation before proceeding. If rollback is authorized, restore the complete consistent offline set before allowing new writes. A database-only rollback can lose messages and invalidate proofs.
5. Verify completion, absence of the pending marker, database integrity, both sets of messages, request keys, attachments, references and unread state. Only then activate the reviewed Fleet build with successor continuity and matching App draft support. Verify the same conversation after startup. Do not start the older build or retry an installer automatically. Retain protected evidence per the approved backup policy.
