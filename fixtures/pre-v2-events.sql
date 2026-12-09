-- sqlite_schema DDL from opening EventStore and DurableStore at 47d3e0058e8d.
-- SQLite creates the FTS5 shadow tables from CREATE VIRTUAL TABLE.

CREATE TABLE event_cursor (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), consumerId TEXT NOT NULL,
          persisted INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0
        ) STRICT;

CREATE TABLE event_inbox (
          position INTEGER PRIMARY KEY, sequence INTEGER UNIQUE, deliveryId TEXT NOT NULL,
          repositoryId INTEGER NOT NULL, objectKind TEXT NOT NULL, objectNumber INTEGER,
          pointer TEXT NOT NULL, status TEXT NOT NULL, event TEXT, state TEXT
        , created_at TEXT, updated_at TEXT, match_outcome TEXT, next_attempt_at INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0) STRICT;

CREATE UNIQUE INDEX event_inbox_delivery ON event_inbox(deliveryId) WHERE status <> 'duplicate';

CREATE INDEX event_inbox_pending ON event_inbox(position) WHERE status = 'pending';

CREATE INDEX event_inbox_object ON event_inbox(repositoryId, objectKind, objectNumber, sequence);

CREATE TABLE event_subscriptions (
          subscriptionId TEXT PRIMARY KEY, repositoryId INTEGER NOT NULL, repository TEXT NOT NULL,
          objectKind TEXT NOT NULL, objectNumber INTEGER NOT NULL, transactionId TEXT NOT NULL,
          role TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL, eventActions TEXT NOT NULL,
          activationSequence INTEGER NOT NULL, activationPosition INTEGER NOT NULL, replayAfter INTEGER NOT NULL,
          deactivationSequence INTEGER, deactivationPosition INTEGER, state TEXT NOT NULL, replayPending INTEGER NOT NULL
        , replay_next_attempt_at INTEGER NOT NULL DEFAULT 0, replay_retry_count INTEGER NOT NULL DEFAULT 0) STRICT;

CREATE INDEX event_subscriptions_object ON event_subscriptions(repositoryId, objectKind, objectNumber);

CREATE INDEX event_subscriptions_replaying ON event_subscriptions(transactionId) WHERE replayPending = 1;

CREATE TABLE event_callback_receipts (
          transactionId TEXT NOT NULL, requestId TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT NOT NULL,
          PRIMARY KEY(transactionId, requestId)
        ) STRICT;

CREATE TABLE event_deliveries (
          deliveryRequestId TEXT PRIMARY KEY, transactionId TEXT NOT NULL, eventKey TEXT NOT NULL,
          payload TEXT NOT NULL, ordering INTEGER NOT NULL, receipt TEXT, stale INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT, acked_at TEXT, next_attempt_at INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
          UNIQUE(transactionId, eventKey)
        ) STRICT;

CREATE INDEX event_deliveries_event ON event_deliveries(eventKey);

CREATE INDEX event_deliveries_pending ON event_deliveries(transactionId, ordering) WHERE receipt IS NULL AND stale = 0;

CREATE TABLE event_routes (
          routeKey TEXT PRIMARY KEY, eventKey TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
          action TEXT NOT NULL, status TEXT NOT NULL
        , created_at TEXT, updated_at TEXT, review_dispatched INTEGER NOT NULL DEFAULT 0, review_repository_id INTEGER, review_pr_number INTEGER, review_head_sha TEXT, next_attempt_at INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0) STRICT;

CREATE INDEX event_routes_event ON event_routes(eventKey);

CREATE INDEX event_routes_pending ON event_routes(action) WHERE status = 'pending';

CREATE TABLE event_pr_broadcasts (
          position INTEGER PRIMARY KEY, review_request_id TEXT, status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'skipped'))
        , next_attempt_at INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0) STRICT;

CREATE INDEX event_pr_broadcasts_pending ON event_pr_broadcasts(position) WHERE status = 'pending';

CREATE TABLE bucket_entry_outbox (
          key TEXT PRIMARY KEY, payload TEXT NOT NULL, ready INTEGER NOT NULL
        , repository TEXT, channel_id TEXT, object_kind TEXT, object_number INTEGER) STRICT;

CREATE INDEX bucket_entry_outbox_ready ON bucket_entry_outbox(ready) WHERE ready = 1;

CREATE TABLE event_reviews (
          repositoryId INTEGER NOT NULL, prNumber INTEGER NOT NULL, headSha TEXT NOT NULL,
          transactionId TEXT NOT NULL, reviewKey TEXT NOT NULL UNIQUE, status TEXT NOT NULL, receipt TEXT,
          PRIMARY KEY(repositoryId, prNumber, headSha)
        ) STRICT;

CREATE TABLE event_issue_snapshots (
          repositoryId INTEGER NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL DEFAULT '', value TEXT, dueAt INTEGER, close_revision INTEGER,
          retry_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(repositoryId, number)
        ) STRICT;

CREATE TABLE github_rate_limits (
          installation_id INTEGER PRIMARY KEY, cooldown_until INTEGER NOT NULL, secondary_streak INTEGER NOT NULL DEFAULT 0
        ) STRICT;

CREATE INDEX event_routes_review_head ON event_routes(review_repository_id, review_pr_number, review_head_sha)
        WHERE review_repository_id IS NOT NULL;

CREATE INDEX bucket_ledger_time ON bucket_entry_outbox(CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.eventTime') END, 'subsec') * 1000) AS INTEGER)) WHERE ready = 1;

CREATE INDEX bucket_ledger_hour ON bucket_entry_outbox(strftime('%Y-%m-%dT%H:00:00Z', CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.eventTime') END, 'subsec') * 1000) AS INTEGER) / 1000.0, 'unixepoch')) WHERE ready = 1;

CREATE INDEX bucket_ledger_repository_time ON bucket_entry_outbox(repository, CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.eventTime') END, 'subsec') * 1000) AS INTEGER)) WHERE ready = 1;

CREATE INDEX bucket_ledger_object_time ON bucket_entry_outbox(repository, object_kind, object_number, CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.eventTime') END, 'subsec') * 1000) AS INTEGER)) WHERE ready = 1;

CREATE INDEX bucket_ledger_transaction_time ON bucket_entry_outbox(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.transactionId') END, CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.eventTime') END, 'subsec') * 1000) AS INTEGER)) WHERE ready = 1;

CREATE VIRTUAL TABLE bucket_entry_fts USING fts5(text);

CREATE TRIGGER bucket_ledger_insert AFTER INSERT ON bucket_entry_outbox WHEN new.ready = 1 BEGIN
      INSERT INTO bucket_entry_fts(rowid, text) VALUES (new.rowid, concat_ws(' ', CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.text') END, CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.generation') END,
  CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.sessionId') END, CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.piSession') END, CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.terminal') END));
    END;

CREATE TRIGGER bucket_ledger_update AFTER UPDATE OF ready, payload ON bucket_entry_outbox BEGIN
      DELETE FROM bucket_entry_fts WHERE rowid = old.rowid AND old.ready = 1;
      INSERT INTO bucket_entry_fts(rowid, text) SELECT new.rowid, concat_ws(' ', CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.text') END, CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.generation') END,
  CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.sessionId') END, CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.piSession') END, CASE WHEN json_valid(new.payload) THEN json_extract(new.payload, '$.terminal') END) WHERE new.ready = 1;
    END;

CREATE TRIGGER bucket_ledger_delete AFTER DELETE ON bucket_entry_outbox WHEN old.ready = 1 BEGIN
      DELETE FROM bucket_entry_fts WHERE rowid = old.rowid;
    END;

CREATE INDEX event_inbox_created ON event_inbox(created_at, position);

CREATE INDEX event_inbox_outcome_created ON event_inbox(match_outcome, created_at, position);

CREATE INDEX event_routes_created ON event_routes(created_at, routeKey);

CREATE INDEX event_deliveries_created ON event_deliveries(created_at, deliveryRequestId);

CREATE TABLE transactions (
        transactionId TEXT PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, envelope TEXT NOT NULL,
        repository TEXT NOT NULL, repository_id INTEGER NOT NULL, object_kind TEXT NOT NULL, object_number INTEGER NOT NULL,
        head_sha TEXT, observed TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        version INTEGER NOT NULL, checkpoint TEXT, role TEXT NOT NULL, sessionId TEXT NOT NULL,
        generation INTEGER NOT NULL, workspace TEXT NOT NULL, piSession TEXT NOT NULL, terminal TEXT, terminalName TEXT,
        replayAfter INTEGER NOT NULL, waitingReason TEXT, summary TEXT NOT NULL, nextProbe INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      , terminalCreatedMs INTEGER, object_title TEXT, last_progress_at INTEGER, stalled_since INTEGER, stall_reason TEXT, ready_at INTEGER, resuming INTEGER NOT NULL DEFAULT 0, queue_block_reason TEXT, queue_position INTEGER, hc_state TEXT, hc_status TEXT, hc_turn TEXT, hc_active_children INTEGER, hc_finished_children TEXT, hc_seen_active_children TEXT, hc_observed_at INTEGER, discord_scope TEXT) STRICT;

CREATE TABLE transaction_leases (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), owner TEXT NOT NULL,
        generation INTEGER NOT NULL, lease_until INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,
        counts_slot INTEGER NOT NULL DEFAULT 1 CHECK(counts_slot IN (0, 1))
      ) STRICT;

CREATE TABLE runner_cleanup_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, terminal TEXT NOT NULL, terminalName TEXT, terminalCreatedMs INTEGER, workspace TEXT NOT NULL,
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('primary', 'review')), mode TEXT NOT NULL CHECK(mode IN ('close', 'remove-finished')),
        reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(transactionId, generation, role, terminal)
      ) STRICT;

CREATE INDEX runner_cleanup_due ON runner_cleanup_queue(next_attempt_at);

CREATE TABLE worktree_cleanup_queue (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), workspace TEXT NOT NULL, reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'blocked')), blocked_reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;

CREATE INDEX worktree_cleanup_due ON worktree_cleanup_queue(status, next_attempt_at);

CREATE TABLE transaction_sessions (
        launch_key TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL, sessionId TEXT NOT NULL, piSession TEXT, terminal TEXT, terminalName TEXT,
        started_at INTEGER NOT NULL, closed_at INTEGER, close_reason TEXT
      ) STRICT;

CREATE INDEX transaction_sessions_history ON transaction_sessions(transactionId, generation, started_at);

CREATE TABLE transaction_review_sessions (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        sessionId TEXT NOT NULL, terminal TEXT, pr_number INTEGER NOT NULL
      , terminalName TEXT, terminalCreatedMs INTEGER) STRICT;

CREATE TABLE transaction_review_claims (
        reviewKey TEXT PRIMARY KEY, transactionId TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL
      ) STRICT;

CREATE TABLE transaction_recovery_audit (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), version INTEGER NOT NULL, generation INTEGER NOT NULL,
        history TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(transactionId, version)
      ) STRICT;

CREATE TABLE transaction_capabilities (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL, sessionId TEXT NOT NULL, digest BLOB NOT NULL, scopes TEXT NOT NULL,
        PRIMARY KEY(transactionId, generation, role, sessionId)
      ) STRICT;

CREATE TABLE callback_receipts (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), requestId TEXT NOT NULL,
        digest TEXT NOT NULL, role TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL,
        receipt TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(transactionId, requestId)
      ) STRICT;

CREATE TABLE transaction_effects (
        key TEXT PRIMARY KEY, transactionId TEXT REFERENCES transactions(transactionId), kind TEXT NOT NULL,
        target TEXT NOT NULL, receipt TEXT, created_at INTEGER NOT NULL
      , message_summary TEXT) STRICT;

CREATE TABLE approvals (
        approvalId TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId),
        generation INTEGER NOT NULL, version INTEGER NOT NULL, scope TEXT NOT NULL, question TEXT NOT NULL,
        approverGroup TEXT NOT NULL, fingerprint TEXT NOT NULL, requestedAt INTEGER NOT NULL,
        receipt TEXT, invalidated TEXT, consumed_at INTEGER,
        reconcile_next_attempt_at INTEGER NOT NULL DEFAULT 0, reconcile_retry_count INTEGER NOT NULL DEFAULT 0
      , handoff TEXT, binding TEXT) STRICT;

CREATE UNIQUE INDEX approvals_worker_pending_v2 ON approvals(transactionId)
        WHERE scope NOT IN ('tx-recovery', 'discord-supplement') AND receipt IS NULL AND invalidated IS NULL;

CREATE UNIQUE INDEX approvals_recovery_pending ON approvals(transactionId) WHERE scope = 'tx-recovery' AND receipt IS NULL AND invalidated IS NULL;

CREATE TABLE issue_origin_links (
        approval_id TEXT PRIMARY KEY NOT NULL REFERENCES approvals(approvalId),
        origin_tx_id TEXT NOT NULL REFERENCES transactions(transactionId),
        target_repository TEXT NOT NULL, issue_number INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;

CREATE INDEX issue_origin_links_tx ON issue_origin_links(origin_tx_id);

CREATE INDEX issue_origin_links_issue ON issue_origin_links(target_repository, issue_number);

CREATE TABLE phase_handoffs (
        handoffKey TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId),
        generation INTEGER NOT NULL, version INTEGER NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        handoff TEXT NOT NULL, created_at INTEGER NOT NULL, presented_at INTEGER
      ) STRICT;

CREATE INDEX phase_handoffs_pending ON phase_handoffs(created_at) WHERE presented_at IS NULL;

CREATE TABLE handoff_presentations (
        cache_key TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE approval_audit (
        approvalId TEXT NOT NULL REFERENCES approvals(approvalId), evidence TEXT NOT NULL,
        reply TEXT NOT NULL, outcome TEXT NOT NULL, created_at INTEGER NOT NULL, transactionId TEXT, PRIMARY KEY(approvalId, evidence)
      ) STRICT;

CREATE TABLE active_ledger (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), phase TEXT NOT NULL,
        status TEXT NOT NULL, waiting_reason TEXT, summary TEXT NOT NULL, session_binding TEXT NOT NULL,
        version INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE ledger_revision (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL) STRICT;

CREATE TABLE hourly_buckets (
        hour TEXT PRIMARY KEY, conversation_id INTEGER, ledger_version INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE bucket_channel_reminders (
        channel_id TEXT NOT NULL, window_start TEXT NOT NULL, scope TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT,
        attempted_at INTEGER, message_id TEXT, PRIMARY KEY (channel_id, window_start)
      ) STRICT;

CREATE TABLE dialogue_buckets (
        guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL, scope_hash TEXT NOT NULL, utc_hour TEXT NOT NULL,
        conversation_id INTEGER, allowed_repos_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, parent_channel_id, scope_hash, utc_hour), UNIQUE (conversation_id)
      ) STRICT;

CREATE TABLE dialogue_turns (
        discord_message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL,
        actual_channel_id TEXT NOT NULL, scope_hash TEXT NOT NULL, utc_hour TEXT NOT NULL,
        conversation_id INTEGER, request_id TEXT NOT NULL UNIQUE, submission_id INTEGER, author_id TEXT NOT NULL,
        inbound_text TEXT NOT NULL, reference_message_id TEXT, status TEXT NOT NULL CHECK(status IN ('queued','outbox','done','withheld')),
        reply_segments_json TEXT NOT NULL DEFAULT '[]', sent_message_ids_json TEXT NOT NULL DEFAULT '[]',
        attempted_segments INTEGER NOT NULL DEFAULT 0, github_calls INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        FOREIGN KEY (guild_id, parent_channel_id, scope_hash, utc_hour)
          REFERENCES dialogue_buckets(guild_id, parent_channel_id, scope_hash, utc_hour)
      ) STRICT;

CREATE INDEX dialogue_turns_bucket ON dialogue_turns(guild_id, parent_channel_id, scope_hash, utc_hour, created_at);

CREATE INDEX dialogue_turns_unfinished ON dialogue_turns(created_at) WHERE status IN ('queued','outbox');

CREATE TABLE dialogue_threads (
        thread_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE native_action_events (
        delivery_id TEXT PRIMARY KEY, pointer TEXT NOT NULL,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;

CREATE TABLE presentation_closed_objects (
        repository TEXT NOT NULL, object_kind TEXT NOT NULL, object_number INTEGER NOT NULL,
        PRIMARY KEY (repository, object_kind, object_number)
      ) STRICT;

CREATE TABLE presentation_pending (
        effect_key TEXT PRIMARY KEY, destination TEXT NOT NULL, notice_json TEXT NOT NULL
      ) STRICT;

CREATE TABLE presentation_slots (
        slot_key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
        disposition TEXT NOT NULL, digest TEXT NOT NULL, update_count INTEGER NOT NULL DEFAULT 1,
        format_version TEXT NOT NULL DEFAULT 'v2', last_notice_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        pending_sync INTEGER NOT NULL DEFAULT 0
      ) STRICT;

CREATE TABLE discord_message_mappings (
        key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT
      , format_version TEXT NOT NULL DEFAULT 'legacy', target_repository TEXT, issue_number INTEGER) STRICT;

CREATE INDEX presentation_slots_pending_sync ON presentation_slots(updated_at) WHERE pending_sync = 1;

CREATE INDEX transactions_updated ON transactions(updated_at);

CREATE INDEX transaction_effects_transaction_created ON transaction_effects(transactionId, created_at, key);

CREATE INDEX discord_message_mappings_target ON discord_message_mappings(channel_id, message_id);

CREATE INDEX presentation_slots_discord_target ON presentation_slots(thread_id, message_id);

CREATE INDEX discord_message_mappings_thread ON discord_message_mappings(thread_id) WHERE thread_id IS NOT NULL;

CREATE INDEX approvals_context ON approvals(transactionId, requestedAt);

CREATE INDEX approval_audit_context ON approval_audit(approvalId, created_at);

CREATE INDEX approval_audit_tx_time ON approval_audit(transactionId, created_at);

CREATE INDEX callback_receipts_context ON callback_receipts(transactionId, created_at);

CREATE INDEX event_deliveries_context ON event_deliveries(transactionId,
          coalesce(CAST(round(unixepoch(created_at, 'subsec') * 1000) AS INTEGER), CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.pointer.receivedAt') END, 'subsec') * 1000) AS INTEGER), 9007199254740991));

CREATE INDEX transaction_effects_context ON transaction_effects(transactionId, created_at);

CREATE INDEX event_callback_receipts_context ON event_callback_receipts(transactionId);

CREATE INDEX transaction_recovery_audit_context ON transaction_recovery_audit(transactionId, created_at);

CREATE INDEX event_subscriptions_context ON event_subscriptions(transactionId);

CREATE INDEX event_inbox_timeline ON event_inbox(coalesce(CAST(round(unixepoch(created_at, 'subsec') * 1000) AS INTEGER), CAST(round(unixepoch(CASE WHEN json_valid(pointer) THEN json_extract(pointer, '$.receivedAt') END, 'subsec') * 1000) AS INTEGER), -8640000000000000));

CREATE INDEX event_deliveries_timeline ON event_deliveries(coalesce(CAST(round(unixepoch(created_at, 'subsec') * 1000) AS INTEGER), CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.pointer.receivedAt') END, 'subsec') * 1000) AS INTEGER), -8640000000000000));

CREATE INDEX transaction_effects_unlinked ON transaction_effects(kind, key) WHERE transactionId IS NULL;
