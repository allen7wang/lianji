-- Synthetic database before user_version, unit and restSeconds.
CREATE TABLE exercises (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, muscle TEXT NOT NULL,
  equipment TEXT NOT NULL, isCustom INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE plans (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL, createdAt TEXT NOT NULL
);
CREATE TABLE plan_items (
  id TEXT PRIMARY KEY NOT NULL, planId TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  exerciseId TEXT NOT NULL REFERENCES exercises(id), sortOrder INTEGER NOT NULL,
  sets INTEGER NOT NULL, reps INTEGER NOT NULL, weight REAL NOT NULL
);
CREATE TABLE workouts (
  id TEXT PRIMARY KEY NOT NULL, planId TEXT REFERENCES plans(id) ON DELETE SET NULL,
  name TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, note TEXT NOT NULL
);
CREATE TABLE workout_sets (
  id TEXT PRIMARY KEY NOT NULL, workoutId TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  exerciseId TEXT NOT NULL REFERENCES exercises(id), sortOrder INTEGER NOT NULL,
  setNumber INTEGER NOT NULL, weight REAL NOT NULL, reps INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_workout_sets_workout ON workout_sets(workoutId);

INSERT INTO exercises VALUES
  ('generated', '杠铃卧推', '胸', '杠铃', 0),
  ('custom', '杠铃卧推', '胸', '自定义', 1);
INSERT INTO plans VALUES ('p', '合成计划', '保留计划笔记', '2025-03-01');
INSERT INTO plan_items VALUES ('i', 'p', 'generated', 0, 3, 8, 60);
INSERT INTO workouts VALUES ('w', 'p', '合成训练', '2025-03-02T09:00Z', '2025-03-02T09:30Z', '保留训练笔记');
INSERT INTO workout_sets VALUES
  ('s1', 'w', 'generated', 0, 1, 62.5, 7, 1),
  ('s2', 'w', 'custom', 1, 1, 22.5, 5, 1);
