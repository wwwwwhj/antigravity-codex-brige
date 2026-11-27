import fs from 'node:fs';
import path from 'node:path';
import type {
  BridgeSettings,
  BridgeTask,
  HourlyCounterState,
  TemplateSuite,
} from '../shared/types.ts';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SUITES,
  normalizeModelOptions,
  normalizeReasoningEffort,
} from '../shared/default-presets.ts';

const MAX_STORED_TASKS = 100;
const HOUR_MS = 60 * 60 * 1000;

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return structuredClone(fallback);
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return structuredClone(fallback);
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class BridgeStore {
  readonly dataDir: string;
  private tasks: BridgeTask[];
  private suites: TemplateSuite[];
  private settings: BridgeSettings;
  private hourlyCounter: HourlyCounterState;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });

    const loadedSettings = readJsonSafe<Partial<BridgeSettings>>(
      this.settingsPath,
      DEFAULT_SETTINGS,
    );
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...loadedSettings,
      modelOptions: normalizeModelOptions(loadedSettings.modelOptions),
      defaultModel:
        typeof loadedSettings.defaultModel === 'string' ? loadedSettings.defaultModel.trim() : '',
      defaultReasoningEffort: normalizeReasoningEffort(loadedSettings.defaultReasoningEffort),
    };

    const loadedSuites = readJsonSafe<TemplateSuite[] | null>(this.templatesPath, null);
    this.suites =
      Array.isArray(loadedSuites) && loadedSuites.length > 0
        ? loadedSuites
        : structuredClone(DEFAULT_SUITES);

    this.hourlyCounter = readJsonSafe<HourlyCounterState>(this.hourlyPath, {
      windowStartIso: new Date().toISOString(),
      count: 0,
    });
    this.normalizeHourlyWindow();

    const loadedTasks = readJsonSafe<BridgeTask[]>(this.tasksPath, []);
    const now = new Date().toISOString();
    // Clean up any stale in-flight tasks from a previous server crash/restart
    this.tasks = loadedTasks.map((t) => {
      const normalized = {
        ...t,
        model: typeof t.model === 'string' ? t.model.trim() : '',
        reasoningEffort: normalizeReasoningEffort(t.reasoningEffort),
      };
      if (normalized.status === 'working' || normalized.status === 'queued') {
        return {
          ...normalized,
          status: 'aborted' as const,
          finishedAt: now,
          updatedAt: now,
          errorMessage: 'MCP server restarted while task was active.',
          events: [
            ...normalized.events,
            {
              id: `ev_${Date.now()}_restart`,
              kind: 'system' as const,
              timestamp: now,
              text: '服务重启，已安全终止残留的运行/排队状态。',
            },
          ],
        };
      }
      return normalized;
    });

    this.persistAll();
  }

  private get tasksPath(): string {
    return path.join(this.dataDir, 'tasks.json');
  }

  private get templatesPath(): string {
    return path.join(this.dataDir, 'templates.json');
  }

  private get settingsPath(): string {
    return path.join(this.dataDir, 'settings.json');
  }

  private get hourlyPath(): string {
    return path.join(this.dataDir, 'hourly.json');
  }

  private persistAll(): void {
    this.saveTasks();
    this.saveSuites(this.suites);
    this.saveSettings(this.settings);
    this.saveHourly();
  }

  private normalizeHourlyWindow(nowMs = Date.now()): void {
    const startMs = Date.parse(this.hourlyCounter.windowStartIso);
    if (!Number.isFinite(startMs) || nowMs - startMs >= HOUR_MS) {
      this.hourlyCounter = {
        windowStartIso: new Date(nowMs).toISOString(),
        count: 0,
      };
      this.saveHourly();
    }
  }

  getTasks(): BridgeTask[] {
    return this.tasks;
  }

  getTask(id: string): BridgeTask | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  upsertTask(task: BridgeTask): void {
    const idx = this.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      this.tasks[idx] = task;
    } else {
      this.tasks.unshift(task);
    }
    if (this.tasks.length > MAX_STORED_TASKS) {
      let excess = this.tasks.length - MAX_STORED_TASKS;
      for (let i = this.tasks.length - 1; i >= 0 && excess > 0; i--) {
        if (['done', 'failed', 'aborted'].includes(this.tasks[i].status)) {
          this.tasks.splice(i, 1);
          excess--;
        }
      }
    }
    this.saveTasks();
  }

  deleteTask(id: string): boolean {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length !== before) {
      this.saveTasks();
      return true;
    }
    return false;
  }

  saveTasks(): void {
    writeJsonAtomic(this.tasksPath, this.tasks);
  }

  getSuites(): TemplateSuite[] {
    return this.suites;
  }

  saveSuites(suites: TemplateSuite[]): TemplateSuite[] {
    this.suites = suites.length > 0 ? suites : structuredClone(DEFAULT_SUITES);
    writeJsonAtomic(this.templatesPath, this.suites);
    return this.suites;
  }

  getSettings(): BridgeSettings {
    return this.settings;
  }

  saveSettings(patch: Partial<BridgeSettings>): BridgeSettings {
    const next: BridgeSettings = {
      ...this.settings,
      ...patch,
    };
    next.maxConcurrent = Math.max(1, Math.min(5, Math.round(Number(next.maxConcurrent) || 1)));
    next.timeoutMinutes = Math.max(1, Math.min(60, Math.round(Number(next.timeoutMinutes) || 10)));
    next.hourlyCap = Math.max(1, Math.min(200, Math.round(Number(next.hourlyCap) || 20)));
    next.overflowPolicy = next.overflowPolicy === 'queue' ? 'queue' : 'block';
    next.workspaceWriteLock = Boolean(next.workspaceWriteLock);
    next.defaultEphemeral = Boolean(next.defaultEphemeral);
    next.modelOptions = normalizeModelOptions(next.modelOptions, this.settings.modelOptions);
    next.defaultModel = typeof next.defaultModel === 'string' ? next.defaultModel.trim() : '';
    next.defaultReasoningEffort = normalizeReasoningEffort(next.defaultReasoningEffort);
    next.codexPath = typeof next.codexPath === 'string' ? next.codexPath.trim() : '';
    this.settings = next;
    writeJsonAtomic(this.settingsPath, this.settings);
    return this.settings;
  }

  getHourlyCounter(nowMs = Date.now()): HourlyCounterState {
    this.normalizeHourlyWindow(nowMs);
    return this.hourlyCounter;
  }

  incrementHourlyCounter(nowMs = Date.now()): HourlyCounterState {
    this.normalizeHourlyWindow(nowMs);
    this.hourlyCounter.count += 1;
    this.saveHourly();
    return this.hourlyCounter;
  }

  resetHourlyCounter(nowMs = Date.now()): HourlyCounterState {
    this.hourlyCounter = {
      windowStartIso: new Date(nowMs).toISOString(),
      count: 0,
    };
    this.saveHourly();
    return this.hourlyCounter;
  }

  private saveHourly(): void {
    writeJsonAtomic(this.hourlyPath, this.hourlyCounter);
  }
}
