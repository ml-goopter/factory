import {z} from 'zod';

export const AgentModelSchema = z
  .object({
    model: z.string(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
  })
  .strict();
export type AgentModel = z.infer<typeof AgentModelSchema>;

export const StaticCheckSchema = z
  .object({
    name: z.string(),
    command: z.string(),
    fix: z.string().optional(),
    when: z.array(z.string()).optional(),
    timeoutMs: z.number().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type StaticCheck = z.infer<typeof StaticCheckSchema>;

export const StaticCheckOutcomeSchema = z
  .object({
    name: z.string(),
    command: z.string(),
    exitCode: z.number(),
    outputTail: z.string(),
    durationMs: z.number(),
  })
  .strict();
export type StaticCheckOutcome = z.infer<typeof StaticCheckOutcomeSchema>;

export const TestSpecSchema = z
  .object({
    command: z
      .string()
      .refine(command => command.split('{suites}').length === 2, {
        message: 'command must contain {suites} exactly once',
      }),
    suitePattern: z.string().refine(
      pattern => {
        try {
          new RegExp(pattern);
          return true;
        } catch {
          return false;
        }
      },
      {message: 'suitePattern must compile as a regular expression'},
    ),
    item: z.string().optional(),
    join: z.string().optional(),
    timeoutMs: z.number().int().positive().max(2147423647).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type TestSpec = z.infer<typeof TestSpecSchema>;

export const AgentTestRunSchema = z
  .object({
    suites: z.array(z.string()),
    exitCode: z.number(),
    durationMs: z.number(),
    changedFiles: z.array(z.string()),
    outputTail: z.string(),
    at: z.string(),
  })
  .strict();
export type AgentTestRun = z.infer<typeof AgentTestRunSchema>;

export const TaskSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    goal: z.string(),
    acceptanceCriteria: z.array(z.string()),
    scope: z
      .object({
        include: z.array(z.string()),
        exclude: z.array(z.string()).optional(),
      })
      .strict(),
    context: z.string().optional(),
    checks: z.array(StaticCheckSchema).optional(),
    tests: z
      .object({suites: z.array(z.string())})
      .strict()
      .optional(),
  })
  .strict();
export type Task = z.infer<typeof TaskSchema>;

export const SeveritySchema = z.enum(['critical', 'important', 'minor']);
export type Severity = z.infer<typeof SeveritySchema>;

const LEGACY_SEVERITIES: Record<string, Severity> = {
  blocking: 'important',
  nit: 'minor',
};

function currentSeverity(value: unknown): unknown {
  return typeof value === 'string' && Object.hasOwn(LEGACY_SEVERITIES, value)
    ? LEGACY_SEVERITIES[value]
    : value;
}

export function blocksApproval(finding: {severity: Severity}): boolean {
  return finding.severity !== 'minor';
}

const findingFields = {
  category: z.enum([
    'correctness',
    'acceptance',
    'security',
    'tests',
    'design',
    'style',
  ]),
  file: z.string(),
  line: z.number().optional(),
  claim: z.string(),
  evidence: z.string(),
  suggestedFix: z.string().optional(),
};

export const NewFindingSchema = z
  .object({severity: SeveritySchema, ...findingFields})
  .strict();
export type NewFinding = z.infer<typeof NewFindingSchema>;

export const FindingSchema = z
  .object({
    id: z.string(),
    severity: z.preprocess(currentSeverity, SeveritySchema),
    ...findingFields,
  })
  .strict();
export type Finding = z.infer<typeof FindingSchema>;

export const ChangeSetSchema = z
  .object({
    files: z.array(
      z
        .object({
          path: z.string(),
          status: z.enum(['added', 'modified', 'deleted']),
        })
        .strict(),
    ),
    diff: z.string(),
    outOfScope: z.array(z.string()),
  })
  .strict();
export type ChangeSet = z.infer<typeof ChangeSetSchema>;

function withoutMaxRounds(limits: unknown): unknown {
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) {
    return limits;
  }
  return Object.fromEntries(
    Object.entries(limits).filter(([key]) => key !== 'maxRounds'),
  );
}

export const PipelineRequestSchema = z
  .object({
    task: TaskSchema,
    repo: z.object({path: z.string(), baseRef: z.string()}).strict(),
    limits: z.preprocess(
      withoutMaxRounds,
      z.object({maxBudgetUsd: z.number().optional()}).strict(),
    ),
    models: z
      .object({
        implementation: AgentModelSchema.optional(),
        review: AgentModelSchema.optional(),
      })
      .strict()
      .optional(),
    implementation: z
      .object({
        systemPromptFile: z.string().optional(),
        skillsDir: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PipelineRequest = z.infer<typeof PipelineRequestSchema>;

export const ImplementationRequestSchema = z
  .object({
    task: TaskSchema,
    round: z.number(),
    findingsToAddress: z.array(FindingSchema),
    failedChecks: z.array(StaticCheckOutcomeSchema),
    guidance: z.array(z.string()).optional(),
  })
  .strict();
export type ImplementationRequest = z.infer<typeof ImplementationRequestSchema>;

export const ImplementationResponseSchema = z
  .object({
    status: z.enum(['complete', 'partial', 'blocked']),
    summary: z.string(),
    responses: z.array(
      z
        .object({
          findingId: z.string(),
          action: z.enum(['fixed', 'disputed']),
          note: z.string(),
        })
        .strict(),
    ),
    testsRun: z.array(
      z
        .object({
          command: z.string(),
          passed: z.boolean(),
          summary: z.string(),
        })
        .strict(),
    ),
    blockers: z.array(z.string()),
    testSuites: z
      .array(z.object({suite: z.string(), file: z.string()}).strict())
      .max(20)
      .optional(),
  })
  .strict();
export type ImplementationResponse = z.infer<
  typeof ImplementationResponseSchema
>;

export const StaticCheckRequestSchema = z
  .object({
    worktreePath: z.string(),
    baseRef: z.string(),
    round: z.number(),
    checks: z.array(StaticCheckSchema),
    scope: TaskSchema.shape.scope,
    tests: z
      .object({
        spec: TestSpecSchema,
        suites: z.array(z.string()),
        agentSuites: z.array(
          z.object({suite: z.string(), file: z.string()}).strict(),
        ),
        runId: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type StaticCheckRequest = z.infer<typeof StaticCheckRequestSchema>;

export const StaticCheckResponseSchema = z
  .object({
    passed: z.boolean(),
    changes: ChangeSetSchema,
    outcomes: z.array(StaticCheckOutcomeSchema),
  })
  .strict();
export type StaticCheckResponse = z.infer<typeof StaticCheckResponseSchema>;

export const ReviewRequestSchema = z
  .object({
    task: TaskSchema,
    round: z.number(),
    changes: ChangeSetSchema,
    staticChecks: z.array(StaticCheckOutcomeSchema),
    testsRun: ImplementationResponseSchema.shape.testsRun,
    priorFindings: z.array(FindingSchema),
    disputes: z.array(
      z.object({findingId: z.string(), note: z.string()}).strict(),
    ),
    clarifications: z.array(z.string()).optional(),
  })
  .strict();
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

const PriorStatusSchema = z.array(
  z
    .object({
      findingId: z.string(),
      status: z.enum(['resolved', 'unresolved', 'withdrawn']),
    })
    .strict(),
);

export const ReviewResponseSchema = z
  .object({
    findings: z.array(FindingSchema),
    priorStatus: PriorStatusSchema,
    strengths: z.array(z.string()).optional(),
    declinedToJudge: z.array(z.string()).optional(),
  })
  .strict();
export type ReviewResponse = z.infer<typeof ReviewResponseSchema>;

export const ReviewAgentOutputSchema = z
  .object({
    findings: z.array(NewFindingSchema),
    priorStatus: PriorStatusSchema,
    strengths: z.array(z.string()),
    declinedToJudge: z.array(z.string()),
  })
  .strict();
export type ReviewAgentOutput = z.infer<typeof ReviewAgentOutputSchema>;

export interface AgentCall<Req, Res> {
  request: Req;
  response: Res;
  sessionId: string;
  costUsd: number;
  subagents?: number;
}

export function agentCallSchema<Req extends z.ZodType, Res extends z.ZodType>(
  request: Req,
  response: Res,
) {
  return z
    .object({
      request,
      response,
      sessionId: z.string(),
      costUsd: z.number(),
      subagents: z.number().int().nonnegative().optional(),
    })
    .strict();
}

export const StaticCheckStepSchema = z
  .object({
    request: StaticCheckRequestSchema,
    response: StaticCheckResponseSchema,
  })
  .strict();

const ImplementationCallSchema = agentCallSchema(
  ImplementationRequestSchema,
  ImplementationResponseSchema,
);

export const RoundSchema = z
  .object({
    round: z.number(),
    implementation: ImplementationCallSchema,
    staticCheck: StaticCheckStepSchema,
    staticRetry: z
      .object({
        implementation: ImplementationCallSchema,
        staticCheck: StaticCheckStepSchema,
        agentTestRuns: z.array(AgentTestRunSchema).optional(),
      })
      .strict()
      .optional(),
    agentTestRuns: z.array(AgentTestRunSchema).optional(),
    review: agentCallSchema(
      ReviewRequestSchema,
      ReviewResponseSchema,
    ).optional(),
  })
  .strict();
export type Round = z.infer<typeof RoundSchema>;

export const PipelineOutcomeSchema = z.enum([
  'approved',
  'max_rounds',
  'budget_exceeded',
  'blocked',
  'error',
]);
export type PipelineOutcome = z.infer<typeof PipelineOutcomeSchema>;

export const AnswerBySchema = z.enum(['user', 'session']);
export type AnswerBy = z.infer<typeof AnswerBySchema>;

export const AnswerSchema = z
  .object({
    round: z.number(),
    text: z.string(),
    at: z.string(),
    by: AnswerBySchema.optional(),
  })
  .strict();
export type Answer = z.infer<typeof AnswerSchema>;

export const PipelineResponseSchema = z
  .object({
    runId: z.string(),
    outcome: PipelineOutcomeSchema,
    branch: z.string(),
    commit: z.string().optional(),
    worktreePath: z.string(),
    openFindings: z.array(FindingSchema),
    nits: z.array(FindingSchema),
    rounds: z.array(RoundSchema),
    totalCostUsd: z.number(),
    error: z.string().optional(),
    blockers: z.array(z.string()).optional(),
    answers: z.array(AnswerSchema).optional(),
  })
  .strict();
export type PipelineResponse = z.infer<typeof PipelineResponseSchema>;

export const FindingLedgerSchema = z
  .object({
    open: z.array(FindingSchema),
    nits: z.array(FindingSchema),
    nextId: z.number(),
  })
  .strict();
export type FindingLedger = z.infer<typeof FindingLedgerSchema>;

export const RunStateSchema = z
  .object({
    runId: z.string(),
    request: PipelineRequestSchema,
    worktreePath: z.string(),
    baseCommit: z.string().regex(/^[0-9a-f]{40,64}$/),
    round: z.number(),
    step: z.enum([
      'implementation',
      'static_check',
      'review',
      'decide',
      'done',
    ]),
    implementationSessionId: z.string().optional(),
    rounds: z.array(RoundSchema),
    spentUsd: z.number(),
    ledger: FindingLedgerSchema,
    pendingTestRuns: z.array(AgentTestRunSchema).optional(),
    testSnapshot: z.string().optional(),
    error: z.string().optional(),
    answers: z.array(AnswerSchema).optional(),
  })
  .strict();
export type RunState = z.infer<typeof RunStateSchema>;

export const RepoProfileSchema = z
  .object({
    setup: z.array(z.string()).optional(),
    checks: z.array(StaticCheckSchema),
    tests: TestSpecSchema.optional(),
  })
  .strict();
export type RepoProfile = z.infer<typeof RepoProfileSchema>;

export const DEFAULT_MODELS: {implementation: AgentModel; review: AgentModel} =
  {
    implementation: {model: 'claude-opus-5-5', effort: 'high'},
    review: {model: 'claude-opus-5-5', effort: 'xhigh'},
  };
