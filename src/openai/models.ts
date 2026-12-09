import type { CyberAccessProgram } from "../codex/generated/v2/CyberAccessProgram.js";
import type { CodexHost } from "../codex/host.js";

const CACHE_TTL_MS = 60_000;

export interface OpenAIModelList {
  object: "list";
  data: Array<{
    id: string;
    object: "model";
    created: 0;
    owned_by: "openai";
  }>;
}

export interface ModelCapabilities {
  /** Public OpenAI-facing ID, which can be an access-program alias. */
  readonly id: string;
  /** App Server model ID sent to Codex. */
  readonly codexModel: string;
  /** Explicit turn access program selected by an alias. */
  readonly accessProgram?: CyberAccessProgram;
  readonly supportsImage: boolean;
  readonly supportedReasoningEfforts: readonly string[];
}

interface CatalogSnapshot {
  generation: number;
  expiresAt: number;
  models: Map<string, ModelCapabilities>;
}

interface PendingLoad {
  generation: number;
  promise: Promise<Map<string, ModelCapabilities>>;
}

type ModelHost = Pick<CodexHost, "generation" | "modelList">;

function observeAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();

  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Turns `daybreakRed` into the alias suffix `daybreak-red`. */
function accessProgramSuffix(program: CyberAccessProgram): string {
  return program.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/**
 * Adds one `<model>@<program>` alias for each explicit access program that
 * model discovery accepts for this account. `standard` is the default
 * treatment, so it needs no alias. Real model IDs win over aliases.
 */
function withAccessAliases(
  models: Map<string, ModelCapabilities>,
  programs: ReadonlyMap<string, readonly CyberAccessProgram[]>,
): Map<string, ModelCapabilities> {
  const catalog = new Map<string, ModelCapabilities>();
  for (const model of models.values()) {
    catalog.set(model.id, model);
    for (const program of new Set(programs.get(model.id))) {
      if (program === "standard") continue;
      const id = `${model.id}@${accessProgramSuffix(program)}`;
      if (models.has(id) || catalog.has(id)) continue;
      catalog.set(id, { ...model, id, accessProgram: program });
    }
  }
  return catalog;
}

export class ModelCatalog {
  readonly #host: ModelHost;
  #snapshot: CatalogSnapshot | undefined;
  #pending: PendingLoad | undefined;

  constructor(host: ModelHost) {
    this.#host = host;
  }

  async list(signal?: AbortSignal): Promise<OpenAIModelList> {
    const models = await this.load(signal);
    return {
      object: "list",
      data: [...models.values()].map(({ id }) => ({
        id,
        object: "model",
        created: 0,
        owned_by: "openai",
      })),
    };
  }

  async lookup(
    modelId: string,
    signal?: AbortSignal,
  ): Promise<ModelCapabilities | undefined> {
    return (await this.load(signal)).get(modelId);
  }

  private async load(
    signal?: AbortSignal,
  ): Promise<Map<string, ModelCapabilities>> {
    while (true) {
      signal?.throwIfAborted();
      const generation = this.#host.generation;
      const snapshot = this.#snapshot;
      if (
        snapshot?.generation === generation &&
        snapshot.expiresAt > Date.now()
      ) {
        return snapshot.models;
      }

      let pending = this.#pending;
      if (pending?.generation !== generation) {
        const controller = new AbortController();
        pending = {
          generation,
          promise: this.fetchAll(controller.signal).then((models) => {
            if (this.#host.generation === generation) {
              this.#snapshot = {
                generation,
                expiresAt: Date.now() + CACHE_TTL_MS,
                models,
              };
            }
            return models;
          }),
        };
        this.#pending = pending;
        const completed = pending;
        const clear = (): void => {
          if (this.#pending === completed) this.#pending = undefined;
        };
        void pending.promise.then(clear, clear);
      }

      const models = await observeAbort(pending.promise, signal);

      if (this.#host.generation !== generation) continue;
      return models;
    }
  }

  private async fetchAll(
    signal?: AbortSignal,
  ): Promise<Map<string, ModelCapabilities>> {
    const models = new Map<string, ModelCapabilities>();
    const programs = new Map<string, readonly CyberAccessProgram[]>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (true) {
      const page = await this.#host.modelList(
        cursor === undefined
          ? { includeHidden: false }
          : { cursor, includeHidden: false },
        signal,
      );
      for (const model of page.data) {
        const inputModalities = model.inputModalities ?? ["text", "image"];
        if (model.hidden || !inputModalities.includes("text")) continue;
        models.set(model.id, {
          id: model.id,
          codexModel: model.id,
          supportsImage: inputModalities.includes("image"),
          supportedReasoningEfforts: model.supportedReasoningEfforts.map(
            ({ reasoningEffort }) => reasoningEffort,
          ),
        });
        programs.set(model.id, model.availableAccessPrograms?.cyber ?? []);
      }

      if (page.nextCursor === null) return withAccessAliases(models, programs);
      if (seenCursors.has(page.nextCursor)) {
        throw new Error("Codex model pagination cursor cycle");
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }
}
