/** One field, described the way the assistant needs it. */
export interface FieldDescription {
  /** Observed document/element identity prevents reuse across same-labelled controls. */
  identity?: string;
  role?: string;
  name?: string;
  placeholder?: string;
  /** What is already in the field, so the assistant can avoid repeating it. */
  currentValue?: string;
}

/** The part of the page the assistant may look at. */
export interface PageExcerpt {
  title?: string;
  url?: string;
  /** Bounded page text. Never the whole document. */
  text?: string;
}

export interface TextRequest {
  /** What the task is trying to achieve. */
  goal: string;
  /**
   * A concrete value, used as-is and without a model call.
   *
   * Distinct from `instruction` on purpose. Inferring "this looks like a value"
   * from free text would eventually type a description such as "user email"
   * straight into a form, so a value is only ever a value when it is declared
   * as one.
   */
  value?: string;
  /** A description of the value to derive, e.g. "the search term from the goal". */
  instruction?: string;
  field: FieldDescription;
  page?: PageExcerpt;
  variables?: Record<string, string>;
  history?: Array<{ action: string; text?: string }>;
  signal?: AbortSignal;
}

/**
 * Resolve the value for one field.
 *
 * `null` is a first-class answer meaning "cannot be determined". Callers must
 * type nothing in that case — guessing a value into a real form is worse than
 * leaving it empty and handing back.
 */
export interface TextAssistant {
  resolve(request: TextRequest): Promise<string | null>;
}
