/**
 * Shared pure-TypeScript data types for OIAIC (runtime-agnostic: Bun + Cloudflare D1).
 */
export type Status = "live" | "final" | "upcoming" | "draft";
export type ContestFormat = "oi" | "icpc";
export type ResourceCategory = "transcript" | "submissions" | "materials" | "video";

export interface ModelRow {
  id: string;
  slug: string;
  org: string;
  joined: string;
  avatar: string | null;
}

export interface ContestRow {
  id: string;
  name: string;
  date: string;
  status: Status;
  format: ContestFormat;
  max_score: number | null;
  penalty_per_wa: number;
  counted: number;
  hidden: number;
  desc: string;
  scoring: string;
}

export interface ProblemRow {
  contest_id: string;
  ord: number;
  code: string;
  id: string;
  label: string | null;
  tl: string | null;
  ml: string | null;
  type: string | null;
  max_score: number | null;
  url: string | null;
}

export interface ResultRow {
  contest_id: string;
  entry_id: string;
  model_id: string | null;
  team_name: string | null;
  members: string | null;
  seat: string | null;
  duration: string | null;
  tool_calls: number | null;
  score: number | null;
  solved: number | null;
  penalty: number | null;
  season_points: number | null;
  note: string | null;
}

export interface ProblemScoreRow {
  contest_id: string;
  entry_id: string;
  problem_id: string;
  score: number | null;
  verdict: string | null;
  wrong_tries: number;
  ac_time_min: number | null;
  first_blood: number;
  detail: string | null;
}

export interface ScheduleRow {
  id: number;
  contest_id: string;
  ord: number;
  t: string;
  text: string;
}

export interface ResourceRow {
  id: number;
  contest_id: string;
  category: ResourceCategory;
  model_id: string | null;
  label: string;
  desc: string;
  url: string | null;
  tag: string | null;
}

export interface Snapshot {
  config: Record<string, any>;
  models: ModelRow[];
  contests: ContestRow[];
  problems: ProblemRow[];
  results: ResultRow[];
  problemScores: ProblemScoreRow[];
  schedules: ScheduleRow[];
  resources: ResourceRow[];
}
