import type { BridgeSettings, DelegationLoopMode, ReasoningEffort, TemplateSuite } from './types.ts';

export const MODEL_PRESETS: readonly string[] = [
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'o3',
];

export const REASONING_EFFORT_OPTIONS: readonly { value: ReasoningEffort; label: string }[] = [
  { value: '', label: '默认思考' },
  { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
];

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  switch (value) {
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
      return value;
    default:
      return '';
  }
}

export function normalizeModelOptions(value: unknown, fallback: readonly string[] = MODEL_PRESETS): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeDelegationLoopMode(value: unknown): DelegationLoopMode {
  switch (value) {
    case 'strict':
    case 'advisory':
    case 'off':
      return value;
    default:
      return 'strict';
  }
}

export const DEFAULT_SETTINGS: BridgeSettings = {
  maxConcurrent: 1,
  overflowPolicy: 'queue',
  workspaceWriteLock: true,
  worktreeMode: false,
  timeoutMinutes: 0,
  hourlyCap: 0,
  defaultSandbox: 'workspace-write',
  allowAutoVerify: true,
  defaultEphemeral: false,
  delegationLoopMode: 'strict',
  autoResumeRework: true,
  conversationSessionReuse: false,
  conversationSessionIdleMinutes: 60,
  conversationSessionContextLimitPercent: 80,
  modelOptions: [...MODEL_PRESETS],
  reviewDefaultModel: '',
  reviewDefaultReasoningEffort: '',
  defaultModel: '',
  defaultReasoningEffort: '',
  codexPath: '',
  observeLocalQuota: false,
};

export const DEFAULT_REVIEW_PROMPT = '根据本次任务只读审核需求或代码。审核需求时，对照原文检查目标、范围、歧义、冲突、边界场景和验收标准，指出待确认的问题及其影响。审核代码时，对照需求检查正确性、回归风险和测试覆盖。按严重程度列出发现，引用对应需求条目或代码位置；未发现问题时说明检查范围。';

export const ROLE_SUITE: TemplateSuite = {
  id: 'codex-task-roles',
  name: '执行与审核',
  templates: [
    {
      id: 'codex-execute',
      name: '执行任务',
      sandbox: 'workspace-write',
      verifyCommand: '',
      prompt: '根据本次需求完成实现或修复，遵循项目约定。验证受影响的行为，汇报改动和验证结果。',
    },
    {
      id: 'codex-review',
      name: '审核任务',
      sandbox: 'read-only',
      verifyCommand: '',
      prompt: DEFAULT_REVIEW_PROMPT,
    },
  ],
};

export const DEFAULT_SUITES: TemplateSuite[] = [
  ROLE_SUITE,
  {
    id: 'frontend-ts',
    name: '前端 / TypeScript 套装',
    templates: [
      {
        id: 'fe-unit-test',
        name: '补齐边界单测',
        sandbox: 'workspace-write',
        verifyCommand: 'npm test -- --run',
        prompt: [
          '严格按以下固定规范执行：',
          '1. 仅新增或修改对应测试文件，不改动业务源码逻辑。',
          '2. 覆盖正常路径、空值/异常输入与边界条件。',
          '3. 跑通测试并输出精简改动摘要（列出新增用例和涉及文件）。',
        ].join('\n'),
      },
      {
        id: 'fe-lint-fix',
        name: '批量修 TS / ESLint',
        sandbox: 'workspace-write',
        verifyCommand: 'npm run typecheck && npm run lint',
        prompt: [
          '严格按以下固定规范修复静态检查问题：',
          '1. 仅修复 TypeScript 类型报错与 ESLint 警告，禁止使用 any 或 @ts-ignore 敷衍。',
          '2. 保持运行时行为完全不变，不顺手重构无关代码。',
          '3. 校验通过后简要汇报修复清单。',
        ].join('\n'),
      },
      {
        id: 'fe-dead-code',
        name: '只读排查未使用导出',
        sandbox: 'read-only',
        verifyCommand: '',
        ephemeral: true,
        prompt: [
          '以只读模式扫描指定目录：',
          '1. 找出未被引用的导出函数、组件或冗余类型。',
          '2. 严禁修改任何文件，仅按「路径 / 符号 / 建议」输出清单。',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'python-backend',
    name: 'Python 后端套装',
    templates: [
      {
        id: 'py-pytest',
        name: '补齐 Pytest 单测',
        sandbox: 'workspace-write',
        verifyCommand: 'pytest -q',
        prompt: [
          '为指定模块补齐 pytest 单元测试：',
          '1. 复用现有 conftest fixture，所有外部网络与数据库 IO 必须 mock。',
          '2. 不修改业务代码，确保 pytest 全部通过并输出用例摘要。',
        ].join('\n'),
      },
      {
        id: 'py-typing',
        name: '补全类型注解与 Docstring',
        sandbox: 'workspace-write',
        verifyCommand: 'mypy src/ && ruff check .',
        prompt: [
          '为指定文件补全 Python 3.11+ 类型注解与 Google 风格 Docstring：',
          '1. 不改变运行时行为和函数公开签名。',
          '2. 确保 mypy 与 ruff 检查通过。',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'general-ops',
    name: '通用迁移与文档套装',
    templates: [
      {
        id: 'gen-batch-migrate',
        name: '按规则机械替换迁移',
        sandbox: 'workspace-write',
        verifyCommand: '',
        prompt: [
          '严格执行机械式批量迁移：',
          '1. 仅按给定映射规则替换目标调用/导入路径。',
          '2. 遇到规则未覆盖的模糊情况立即跳过并在最终总结中列明，不要自作主张改写。',
        ].join('\n'),
      },
      {
        id: 'gen-doc-sync',
        name: '同步 README / 接口文档',
        sandbox: 'workspace-write',
        verifyCommand: '',
        prompt: [
          '根据最新源码同步更新对应 Markdown 文档：',
          '1. 仅更新参数表、配置项和命令示例，保持原有语调和结构一致。',
        ].join('\n'),
      },
    ],
  },
];
