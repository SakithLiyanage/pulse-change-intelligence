/**
 * Public types for @pulse/change-engine.
 *
 * The engine is deliberately independent of any storage, network or SaaS concern:
 * it receives HTML (or already-extracted content) and returns plain data.
 */

export type MonitorType =
  | 'general'
  | 'price'
  | 'deadline'
  | 'job'
  | 'documentation'
  | 'research';

export type Sensitivity = 'low' | 'medium' | 'high';

export type UserImportance = 'low' | 'normal' | 'high' | 'critical';

export type ImportanceLevel = 'informational' | 'low' | 'medium' | 'high' | 'critical';

export type ChangeCategory =
  | 'addition'
  | 'removal'
  | 'modification'
  | 'price_change'
  | 'deadline_change'
  | 'status_change'
  | 'availability_change'
  | 'document_update'
  | 'policy_update'
  | 'schedule_change'
  | 'structural_change'
  | 'other';

/**
 * A description of a user-selected element, captured in the browser.
 * Several independent signals are stored so that the element can be found again
 * after the page markup drifts: a CSS selector alone is not trusted.
 */
export interface TargetFingerprint {
  /** CSS selector built from stable attributes where possible. */
  selector?: string;
  /** Positional path: e.g. "html>body>main:1>div:3>p:2" (tag:nth-of-type, 1-based). */
  domPath?: string;
  tag?: string;
  id?: string;
  /** Classes that do not look generated (no hashes or long digit runs). */
  stableClasses?: string[];
  /** Stable attributes such as itemprop, data-testid, aria-label, role, name. */
  attributes?: Record<string, string>;
  /** First ~300 characters of normalized text at selection time. */
  textSample?: string;
  /** Text of the nearest preceding heading, used as a contextual anchor. */
  headingContext?: string;
}

export interface LocateResult {
  found: boolean;
  /** Outer HTML of the located element (or the whole document for full-page). */
  html: string;
  strategy: 'full_page' | 'id' | 'selector' | 'dom_path' | 'attributes' | 'fuzzy' | 'none';
  /** 0..1 – how sure the locator is that this is the element the user picked. */
  confidence: number;
}

export interface PriceValue {
  raw: string;
  amount: number;
  currency: string | null;
  /** Short window of surrounding text, useful for pairing and explanations. */
  context: string;
}

export interface NumberValue {
  raw: string;
  value: number;
  unit: string | null;
  context: string;
}

export interface DateValue {
  raw: string;
  /** ISO calendar date, YYYY-MM-DD. When the source had no year, the reference year is assumed. */
  iso: string;
  hasYear: boolean;
  context: string;
}

export interface LinkValue {
  href: string;
  text: string;
}

export type BlockKind = 'heading' | 'paragraph' | 'list_item' | 'table_row' | 'other';

export interface ContentBlock {
  kind: BlockKind;
  text: string;
}

export interface ExtractedContent {
  /** Normalized, human-readable text of the target. */
  text: string;
  /** Text after volatile tokens (relative times, tracking ids) are masked – used for comparison. */
  comparableText: string;
  blocks: ContentBlock[];
  headings: string[];
  prices: PriceValue[];
  numbers: NumberValue[];
  dates: DateValue[];
  links: LinkValue[];
  tables: string[][][];
  /** Availability / status keywords observed in the text, lower-cased. */
  states: string[];
  /** Hash of the block structure (tags only, no classes/ids) – detects structural drift. */
  structureHash: string;
  /** Hash of comparableText. Equal hashes mean "no meaningful text change". */
  contentHash: string;
  title: string | null;
  metadata: Record<string, string>;
  locate: Omit<LocateResult, 'html'>;
}

export interface ExtractOptions {
  /** When omitted, the whole document (minus navigation and chrome) is used. */
  target?: TargetFingerprint;
  /** Extra CSS selectors to strip before extraction. */
  ignoreSelectors?: string[];
  /** Reference time for resolving dates without a year. Defaults to now. */
  referenceDate?: Date;
  /** Base URL for resolving relative links. */
  baseUrl?: string;
}

export interface CompareContext {
  type?: MonitorType;
  importance?: UserImportance;
  sensitivity?: Sensitivity;
  /** Free-text instructions from the user, passed through to semantic comparators. */
  instructions?: string;
  /** "Now" for time-sensitivity scoring. Defaults to the current time. */
  now?: Date;
}

export interface DiffSegment {
  op: 'equal' | 'insert' | 'delete';
  text: string;
}

export interface ImportanceAssessment {
  /** 0..100 */
  score: number;
  level: ImportanceLevel;
  /** Human-readable factors that contributed to the score. */
  factors: string[];
}

export interface DetectedChange {
  category: ChangeCategory;
  /** Observed text before / after (null for additions / removals). */
  before: string | null;
  after: string | null;
  /** Structured facts, e.g. { from: 20, to: 15, delta: -5, direction: 'decrease' }. */
  details: Record<string, unknown>;
  /** 0..1 – confidence that the classification is right. Not a measure of truth or importance. */
  confidence: number;
  importance: ImportanceAssessment;
  /** Which comparator produced the change. */
  source: 'exact' | 'structural' | 'numeric' | 'date' | 'state' | 'semantic' | string;
}

export interface CompareResult {
  changed: boolean;
  changes: DetectedChange[];
  /** Highest importance among the changes (informational when unchanged). */
  importance: ImportanceAssessment;
  /** Word-level diff of the comparable text, for display. */
  textDiff: DiffSegment[];
  /** Reasons differences were ignored, e.g. "volatile timestamp masked". */
  ignored: string[];
  strategy: Strategy;
  /** True when a semantic comparator was consulted. */
  semanticUsed: boolean;
}

export type Strategy = 'deterministic' | 'hybrid';

export interface SemanticJudgement {
  meaningChanged: boolean;
  category?: ChangeCategory;
  summary?: string;
  confidence: number;
}

/**
 * Optional semantic comparator (typically backed by an LLM). The engine only calls it
 * in "hybrid" mode, and only when deterministic comparators could not explain a text change.
 * Implementations must treat both texts as untrusted data.
 */
export interface SemanticComparator {
  compare(input: {
    previous: string;
    current: string;
    context: CompareContext;
  }): Promise<SemanticJudgement | null>;
}

export interface PluginComparatorInput {
  previous: ExtractedContent;
  current: ExtractedContent;
  context: Required<Pick<CompareContext, 'type' | 'sensitivity' | 'importance'>> & CompareContext;
}

export interface PulsePlugin {
  name: string;
  /** Additional comparators; returned changes are scored by the engine. */
  comparators?: Array<
    (input: PluginComparatorInput) => Array<Omit<DetectedChange, 'importance'>>
  >;
  /** Text-level noise filters applied to comparableText (e.g. mask a store's rotating promo id). */
  noiseFilters?: Array<(text: string) => string>;
  /** CSS selectors to strip before extraction. */
  ignoreSelectors?: string[];
}
