let artifactsPersisted = true

/** Whether Phloem may write plans, run records, or evidence to disk. */
export function isArtifactPersistenceEnabled(): boolean {
  return artifactsPersisted
}

/**
 * Disable artifact writes for headless runs. Returns a restore function so a
 * long-lived process can safely return to its previous persistence mode.
 */
export function disableArtifactPersistence(): () => void {
  const previous = artifactsPersisted
  artifactsPersisted = false
  return () => {
    artifactsPersisted = previous
  }
}
