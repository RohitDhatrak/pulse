export interface Source {
  /**
   * Writes the user's new data into the normalized tables. `changed` is true when any row was inserted or updated.
   * `error`: the pull as a whole failed (access lost, or nothing that is scored came through), whatever it stored before.
   */
  pull(userId: number): Promise<{ changed: boolean; error?: Error }>;
  /** A quick heart-rate-only pull for the live heart-rate view. A source without one (the seed) has nothing to fetch. */
  pullHeartRate?(userId: number): Promise<void>;
}
