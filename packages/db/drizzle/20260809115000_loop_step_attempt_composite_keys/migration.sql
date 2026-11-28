CREATE UNIQUE INDEX "loop_step_attempts_id_project_id_uidx"
  ON "loop_step_attempts" ("id", "project_id");

CREATE UNIQUE INDEX "loop_step_attempts_id_task_id_uidx"
  ON "loop_step_attempts" ("id", "task_id");
