// ---------------------------------------------------------------------------
// Diagnostic categories — one per empirical study domain
// ---------------------------------------------------------------------------

export type DiagnosticCategory =
  | 'n1'
  | 'blocking-io'
  | 'memory'
  | 'loop'
  | 'index'
  | 'resource'
  | 'bundle'
  | 'dom'
  | 'payload'
  | 'redos'
  | 'caching';

// ---------------------------------------------------------------------------
// Severity levels
// ---------------------------------------------------------------------------

export type Severity = 'critical' | 'high' | 'medium' | 'low';

// ---------------------------------------------------------------------------
// Core issue interface — normalized across all study detectors
// ---------------------------------------------------------------------------

export interface DiagnosticIssue {
  /** Stable hash for dedup and baseline comparison. */
  id: string;
  /** Rule identifier, e.g. "loop/regex-in-loop". */
  rule: string;
  /** Top-level category. */
  category: DiagnosticCategory;
  /** Risk level. */
  severity: Severity;
  /** Repo-relative file path. */
  file: string;
  /** 1-based line number. */
  line: number;
  /** 0-based column (optional). */
  column?: number;
  /** One-line summary. */
  title: string;
  /** Actionable explanation. */
  description: string;
  /** The single source line the finding points at, for console output. */
  snippet?: string;
  /**
   * The whole problematic construct — the loop body, the effect, the handler —
   * not just the line the finding points at. Solution generators transform
   * this, so a one-line snippet produces nothing useful: the loop structure and
   * the variable names are what a batch rewrite has to preserve.
   */
  codeBefore?: string;
  /**
   * The database libraries that the file imports (`mongoose`, `typeorm`), set by the payload rules. `find()` and
   * `findAll()` are methods of several libraries, and of a project's own classes, so the call alone does not say
   * which option limits the rows.
   */
  ormImports?: string[];
  /**
   * `codeBefore` rewritten, where the rule that found the problem also knows the
   * fix (the memory rules). Checked before it is set: pasted over `codeBefore`, the
   * file parses and the finding is gone.
   */
  codeAfter?: string;
  /** How to fix. */
  recommendation: string;
  /** e.g. "Study 04, BM-04" */
  studyReference?: string;
  /** e.g. "64× at n=10,000" */
  empiricalSpeedup?: string;
  /** Detection confidence 0.0–1.0. */
  confidence: number;
  /**
   * Left out of a default scan, like the findings of an experimental rule: reported when the scan names the
   * category or the rule, or sets `includeExperimental`. For a rule that is right about some of its findings
   * and can tell which: a blocking call that no request handler was found to reach.
   */
  experimental?: true;
}

// ---------------------------------------------------------------------------
// Rule definition — each detector exposes an array of these
// ---------------------------------------------------------------------------

export interface RuleDefinition {
  /** Unique rule id, e.g. "loop/regex-in-loop". */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Category this rule belongs to. */
  category: DiagnosticCategory;
  /** Default severity. */
  severity: Severity;
  /** Glob patterns for files this rule applies to. */
  filePatterns: string[];
  /** Whether this rule needs a Babel AST (vs raw text). */
  needsAst: boolean;
  /**
   * Experimental rules do not run in a default scan: only when the scan names
   * their category or id, or sets `includeExperimental`. For rules whose
   * findings are mostly not real on the corpora they were measured on (the
   * resource rules: 2 leaks in 122 findings across 359 repositories, Resource
   * Leaks story, 2026-12-27), so a default report carries none of them.
   *
   * `'by-id'` goes one step further: naming the category is not enough. For the
   * five loop rules that report a loop's shape (about 4% real across 51
   * applications, Loops story), which would bury the two that look for more.
   */
  experimental?: boolean | 'by-id';
  /**
   * Called once at the start of each scan, for rules that accumulate state
   * across files. The index rules build a registry of Prisma models from
   * `schema.prisma` and then consult it while scanning query call sites;
   * without a reset, models leak between scans of different projects and
   * produce findings naming fields the current schema does not have.
   */
  reset?: () => void;
  /**
   * Called once after each scan, for rules that can report how much they
   * looked at. A finding count on its own has no denominator: "12 unindexed
   * foreign keys" means something different across 20 foreign keys than
   * across 400, and prevalence is the whole point of an application report.
   * Keys should be namespaced by category, e.g. `index.foreignKeys`.
   */
  metrics?: () => Record<string, number>;
  /**
   * Called once after every file has been scanned, with every issue the rule
   * family reported — the family being the rules that share this function.
   * Returns the issues that replace them. For rules whose finding depends on
   * more than one file: the payload rules see a route in one file send what a
   * repository method in another file returns, and only after both have been
   * scanned can the two be connected. Issues it changes are re-identified.
   */
  finalize?: (issues: DiagnosticIssue[]) => DiagnosticIssue[];
  /** The detection function. Receives file path, content, and optionally an AST. */
  detect(filePath: string, content: string, ast?: any): DiagnosticIssue[];
}

// ---------------------------------------------------------------------------
// Scan configuration
// ---------------------------------------------------------------------------

export interface ScanOptions {
  /** Root directory to scan, and the anchor for relative file paths. */
  targetPath: string;
  /**
   * Directories to actually walk, when the scan covers several sibling
   * directories rather than one tree — `server/{routes,commands,queues}`.
   * Reported paths stay relative to `targetPath`. Omit to walk `targetPath`.
   */
  includePaths?: string[];
  /** Minimum severity to include in results. */
  minSeverity?: Severity;
  /** Filter by category. */
  categories?: DiagnosticCategory[];
  /** Specific rule IDs to enable (default: all). */
  rules?: string[];
  /** Run experimental rules too, without naming them (default: false). */
  includeExperimental?: boolean;
  /** Glob patterns to exclude. */
  exclude?: string[];
}

// ---------------------------------------------------------------------------
// Analysis report — the complete output of a scan
// ---------------------------------------------------------------------------

export interface AnalysisSummary {
  filesScanned: number;
  issuesFound: number;
  bySeverity: Record<Severity, number>;
  byCategory: Record<DiagnosticCategory, number>;
  confidenceScore: number;
}

export interface AnalysisReport {
  version: string;
  timestamp: string;
  target: string;
  summary: AnalysisSummary;
  /**
   * Denominators contributed by the rules that ran — how many foreign keys
   * were examined, how many query sites, and so on. Absent when no active
   * rule reports any.
   */
  metrics?: Record<string, number>;
  issues: DiagnosticIssue[];
}

// ---------------------------------------------------------------------------
// Baseline snapshot — for temporal comparison
// ---------------------------------------------------------------------------

export interface BaselineSnapshot {
  version: string;
  createdAt: string;
  target: string;
  summary: AnalysisSummary;
  issueHashes: string[];
  issues: DiagnosticIssue[];
}

export interface BaselineDiff {
  newIssues: DiagnosticIssue[];
  resolvedIssues: DiagnosticIssue[];
  unchangedCount: number;
  scoreDelta: number;
  previousScore: number;
  currentScore: number;
}
