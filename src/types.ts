// Shapes shared between the host CLI and the sandbox agent (agent/agent.mjs).
export type Step =
  | { op: "goto"; path: string }
  | { op: "fill"; selector: string; field: string; value: string }
  | { op: "click"; selector: string; label: string; method: string; action: string };

export type Variant = "valid" | "empty" | "xss" | "click";

export type FindingKind = "server-error" | "xss" | "a11y" | "overflow" | "broken-link" | "data" | "console" | "exception" | "http" | "target";

export interface Finding {
  key: string;
  kind: FindingKind;
  severity: "high" | "medium";
  title: string;
  detail: string;
  nodeId: string;
  url?: string;
  rawPath?: string;
  shot: string | null;
  rule?: string;
  target?: string;
  href?: string;
  linkText?: string;
  locator?: string;
  locators?: string[];
  method?: string;
  reqPath?: string;
}

export interface Mutation { network: string[]; dom: boolean; any: boolean }

export interface FormAction {
  /** true for a click target outside a form submit (button, [onclick], role=button) */
  locator?: string;
  locatedBy?: string;
  unnamed?: boolean;
  js?: boolean;
  signature: string;
  pagePath: string;
  formSel: string;
  submitSel: string;
  label: string;
  method: string;
  action: string;
  fields: { name: string; tag: string; type: string; value: string }[];
}

export interface AgentResult {
  nodeId: string;
  findings: Finding[];
  timings: Record<string, number>;
  actions?: (FormAction & { steps?: Step[] })[];
  pages?: { path: string; status: number }[];
  resultPath?: string;
  dbDelta?: Record<string, number>;
  mutation?: Mutation;
  targetError?: { count: number; locator: string };
  checkpoint?: string;
  checkpointError?: string;
  error?: string;
  appLog?: string;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  depth: number;
  label: string;
  variant?: Variant;
  signature?: string;
  steps: Step[];
  branchName: string | null;
  diskId: string;
  checkpoint?: string;
  status: "pending" | "running" | "clean" | "bug" | "error";
  newFindings: number;
  mutation?: Mutation;
  execMs?: number;
  branchMs?: number;
  resultPath?: string;
  dbDelta?: Record<string, number>;
  error?: string;
  appLog?: string;
}

export interface FixItem {
  bugNumber: number;
  testFile: string;
  title: string;
  kind: string;
  status: "fixed" | "failed";
  attempts: number;
  explanation: string;
  patch: string;
  patchFile?: string;
  beforeShot: string | null;
  afterShot: string | null;
  alsoFixed: string[];
  broke: string[];
  notes: string[];
  ms: number;
  branch: string;
}

export interface FixSummary {
  model: string;
  wallMs: number;
  items: FixItem[];
  combinedPatch: boolean;
  combined?: { included: number[]; skipped: { bugNumber: number; reason: string }[]; specsPassed: number; specsTotal: number; failures: string[]; branch: string };
}
