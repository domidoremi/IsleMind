-- No transcript, payload, credentials, or reusable permission is stored here.
-- One review + seven requests + four reads + two approvals, writes and
-- continuations + one result fit within this per-run bound.
CREATE TABLE workspace_agent_steps (
  run_id TEXT NOT NULL REFERENCES workspace_agent_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 19),
  kind TEXT NOT NULL CHECK(kind IN ('review','model_request','source_read','note_approval','note_write','continuation','result')),
  state TEXT NOT NULL CHECK(state IN ('pending','running','completed','rejected','cancelled','failed','stale','interrupted','unverified')),
  source_number INTEGER CHECK(source_number BETWEEN 1 AND 4),
  PRIMARY KEY(run_id,sequence)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER workspace_agent_step_start AFTER INSERT ON workspace_agent_runs
BEGIN
  INSERT INTO workspace_agent_steps(run_id,sequence,kind,state) VALUES(new.id,1,'review','completed');
END;

CREATE TRIGGER workspace_agent_step_source AFTER INSERT ON workspace_agent_sources
WHEN EXISTS (SELECT 1 FROM workspace_agent_steps WHERE run_id=new.run_id)
BEGIN
  INSERT INTO workspace_agent_steps(run_id,sequence,kind,state,source_number)
  SELECT new.run_id,max(sequence)+1,'source_read','completed',new.number
  FROM workspace_agent_steps WHERE run_id=new.run_id;
END;

-- Transitions are in the same transaction as the task/result being recorded.
-- Old runs have no ledger and are never assigned steps from inferred history.
CREATE TRIGGER workspace_agent_step_transition AFTER UPDATE OF state ON workspace_agent_runs
WHEN old.state<>new.state AND EXISTS (SELECT 1 FROM workspace_agent_steps WHERE run_id=new.id)
BEGIN
  UPDATE workspace_agent_steps SET state='completed'
  WHERE run_id=new.id AND kind='continuation' AND state='running'
    AND old.state='answering' AND new.state='approval';

  INSERT INTO workspace_agent_steps(run_id,sequence,kind,state)
  SELECT new.id,max(sequence)+1,'note_approval','pending'
  FROM workspace_agent_steps WHERE run_id=new.id HAVING new.state='approval';

  UPDATE workspace_agent_steps SET state=CASE
    WHEN new.state='receipt' THEN CASE
      WHEN (SELECT state FROM note_tasks WHERE id=new.task_id)='cancelled' THEN 'rejected'
      ELSE 'completed' END
    ELSE new.state END
  WHERE run_id=new.id AND kind='note_approval' AND state='pending' AND old.state='approval';

  INSERT INTO workspace_agent_steps(run_id,sequence,kind,state)
  SELECT new.id,max(sequence)+1,'note_write',CASE
    WHEN (SELECT state FROM note_tasks WHERE id=new.task_id)='completed' THEN 'completed'
    ELSE 'unverified' END
  FROM workspace_agent_steps WHERE run_id=new.id
  HAVING old.state='approval' AND new.state='receipt'
    AND (SELECT state FROM note_tasks WHERE id=new.task_id) IN ('completed','unverified');

  INSERT INTO workspace_agent_steps(run_id,sequence,kind,state)
  SELECT new.id,max(sequence)+1,'continuation','running'
  FROM workspace_agent_steps WHERE run_id=new.id HAVING old.state='receipt' AND new.state='answering';

  UPDATE workspace_agent_steps SET state=CASE
    WHEN new.state='finished' AND kind='continuation' THEN 'completed'
    WHEN new.state='finished' THEN 'unverified'
    ELSE new.state END
  WHERE run_id=new.id AND state='running' AND kind IN ('model_request','continuation')
    AND new.state IN ('finished','failed','cancelled','stale','interrupted');

  INSERT INTO workspace_agent_steps(run_id,sequence,kind,state)
  SELECT new.id,max(sequence)+1,'result',CASE
    WHEN new.state='finished' OR new.issue='agent_more_sources' THEN 'completed'
    ELSE new.state END
  FROM workspace_agent_steps WHERE run_id=new.id
  HAVING new.state IN ('finished','failed','cancelled','stale','interrupted');
END;

-- A later read may reconcile an old intermediate receipt with the original
-- saved note. Update the write checkpoint in the same transaction as that receipt.
CREATE TRIGGER workspace_agent_step_note_verified AFTER UPDATE OF state ON note_tasks
WHEN old.state='unverified' AND new.state='completed'
BEGIN
  UPDATE workspace_agent_steps SET state='completed'
  WHERE run_id=(SELECT id FROM workspace_agent_runs WHERE task_id=new.id)
    AND kind='note_write' AND state='unverified';
END;
