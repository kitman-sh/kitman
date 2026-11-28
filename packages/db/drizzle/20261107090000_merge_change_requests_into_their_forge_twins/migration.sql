-- A Run recorded its ChangeRequest under the repository's path and the webhook under the forge's id, so each became two
-- rows and only the webhook's followed the forge. Each path row folds into its twin, which keeps the forge's status.
DO $$
DECLARE
	moved record;
BEGIN
	CREATE TEMPORARY TABLE change_request_twins ON COMMIT DROP AS
	SELECT DISTINCT ON (path.id)
		path.id AS path_id,
		twin.id AS twin_id,
		twin.team_id AS twin_team_id
	FROM change_requests path
	JOIN change_requests twin
		ON twin.repo_binding_id = path.repo_binding_id
		AND twin.provider = path.provider
		AND twin.host = path.host
		AND twin.external_id = path.external_id
		AND twin.provider_repository_id <> twin.owner || '/' || twin.repository_name
	WHERE path.provider_repository_id = path.owner || '/' || path.repository_name
	ORDER BY path.id, twin.created_at DESC, twin.id;

	-- An unlink on either row stays: it keeps the same signal from linking that Task again.
	INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id, unlinked_at, created_at, updated_at)
	SELECT pair.twin_id, link.task_id, link.workspace_id, link.linked_by_actor_type, link.linked_by_actor_id, link.unlinked_at, link.created_at, link.updated_at
	FROM change_request_tasks link
	JOIN change_request_twins pair ON pair.path_id = link.change_request_id
	ON CONFLICT (change_request_id, task_id) DO UPDATE
	SET unlinked_at = COALESCE(change_request_tasks.unlinked_at, EXCLUDED.unlinked_at);

	UPDATE change_request_observations observation
	SET change_request_id = pair.twin_id, team_id = pair.twin_team_id
	FROM change_request_twins pair
	WHERE observation.change_request_id = pair.path_id;

	-- A Step of another Team cannot sit on the twin's Team; the review stays without it.
	UPDATE change_request_reviews review
	SET change_request_id = pair.twin_id,
		team_id = pair.twin_team_id,
		step_attempt_id = CASE
			WHEN EXISTS (SELECT 1 FROM step_attempts attempt WHERE attempt.id = review.step_attempt_id AND attempt.team_id IS NOT DISTINCT FROM pair.twin_team_id)
			THEN review.step_attempt_id
		END
	FROM change_request_twins pair
	WHERE review.change_request_id = pair.path_id;

	-- An attempt's own rows pin its Team, so one of another Team keeps its record without the link.
	UPDATE delivery_attempts attempt
	SET change_request_id = CASE WHEN attempt.team_id IS NOT DISTINCT FROM pair.twin_team_id THEN pair.twin_id END
	FROM change_request_twins pair
	WHERE attempt.change_request_id = pair.path_id;

	-- Continuing, notifying and resolving a review all find a Run's ChangeRequest by who opened it.
	UPDATE change_requests twin
	SET created_by_actor_type = path.created_by_actor_type,
		created_by_actor_id = path.created_by_actor_id,
		created_at = LEAST(twin.created_at, path.created_at),
		step_attempt_id = COALESCE(twin.step_attempt_id, CASE
			WHEN EXISTS (SELECT 1 FROM step_attempts attempt WHERE attempt.id = path.step_attempt_id AND attempt.team_id IS NOT DISTINCT FROM twin.team_id)
			THEN path.step_attempt_id
		END)
	FROM change_request_twins pair
	JOIN change_requests path ON path.id = pair.path_id
	WHERE twin.id = pair.twin_id;

	UPDATE runs run
	SET supersedes_change_request_id = pair.twin_id
	FROM change_request_twins pair
	WHERE run.supersedes_change_request_id = pair.path_id;

	-- A Run still going holds the id in what it replays and waits on; a finished Run's record stays as it was.
	FOR moved IN SELECT path_id, twin_id FROM change_request_twins LOOP
		UPDATE runs
		SET input_json = replace(input_json::text, moved.path_id, moved.twin_id)::jsonb,
			state_json = replace(state_json::text, moved.path_id, moved.twin_id)::jsonb
		WHERE status IN ('pending', 'running', 'blocked')
			AND (input_json::text LIKE '%' || moved.path_id || '%' OR state_json::text LIKE '%' || moved.path_id || '%');

		UPDATE run_journal_activities journal
		SET exit_json = replace(journal.exit_json::text, moved.path_id, moved.twin_id)::jsonb
		FROM runs run
		WHERE run.id = journal.run_id
			AND run.status IN ('pending', 'running', 'blocked')
			AND journal.exit_json::text LIKE '%' || moved.path_id || '%';

		UPDATE run_journal_deferreds journal
		SET exit_json = replace(journal.exit_json::text, moved.path_id, moved.twin_id)::jsonb
		FROM runs run
		WHERE run.id = journal.run_id
			AND run.status IN ('pending', 'running', 'blocked')
			AND journal.exit_json::text LIKE '%' || moved.path_id || '%';

		UPDATE run_event_waits
		SET filter_json = replace(filter_json::text, moved.path_id, moved.twin_id)::jsonb,
			or_json = replace(or_json::text, moved.path_id, moved.twin_id)::jsonb
		WHERE settled_at IS NULL
			AND (filter_json::text LIKE '%' || moved.path_id || '%' OR or_json::text LIKE '%' || moved.path_id || '%');
	END LOOP;

	DELETE FROM change_requests request
	USING change_request_twins pair
	WHERE request.id = pair.path_id;

	-- A path row with no twin takes the id its repository's other rows show, so the next webhook finds it.
	UPDATE change_requests path
	SET provider_repository_id = sibling.provider_repository_id
	FROM (
		SELECT DISTINCT ON (repo_binding_id, provider, host) repo_binding_id, provider, host, provider_repository_id
		FROM change_requests
		WHERE provider_repository_id <> owner || '/' || repository_name
		ORDER BY repo_binding_id, provider, host, created_at DESC, id
	) sibling
	WHERE path.repo_binding_id = sibling.repo_binding_id
		AND path.provider = sibling.provider
		AND path.host = sibling.host
		AND path.provider_repository_id = path.owner || '/' || path.repository_name;
END $$;
