import { revalidateTag } from "next/cache";

/**
 * Cache tags for the database reads in ./runs. Kept in a file of their own so the API
 * routes can clear them without importing the run loaders.
 */
export const RUNS_TAG = "db:runs";

export function runTag(id: string): string {
  return `db:run:${id}`;
}

/** A run was created or changed state: the listing has to be read again. */
export function runsChanged(): void {
  revalidateTag(RUNS_TAG);
}

/** A run finished: its contents and the listing have to be read again. */
export function runFinished(id: string): void {
  revalidateTag(runTag(id));
  revalidateTag(RUNS_TAG);
}
