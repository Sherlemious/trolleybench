import { unstable_cache } from "next/cache";

/**
 * The deployment's build, part of every key for COMPUTED results. The data cache outlives
 * a deploy, so a figure computed by last week's analysis code must not be served by
 * this week's. Inlined at build time by next.config.mjs.
 */
export const BUILD_ID = process.env["TROLLEYBENCH_BUILD_ID"] ?? "dev";

/**
 * `unstable_cache`, but usable outside a Next request too. Tests and scripts call the
 * same loaders with no incremental cache, where Next throws an invariant; there the
 * function simply runs. Errors from `fn` itself are never cached and always rethrown.
 */
export async function cached<T>(
  fn: () => Promise<T>,
  key: string[],
  options: { tags: string[]; revalidate: number },
): Promise<T> {
  try {
    return await unstable_cache(fn, key, options)();
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("incrementalCache missing")) return fn();
    throw cause;
  }
}
