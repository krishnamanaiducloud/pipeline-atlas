// Example feed with a provider-specific envelope and status vocabulary.
export default {
  id: "build-feed",
  decode({ build, tasks, outputs }) {
    const status =
      { ok: "success", error: "failed", busy: "running", waiting: "queued" }[
        build?.result
      ] ?? "unknown";
    return {
      pipeline: {
        id: build?.number,
        project: build?.repo,
        status,
        updatedAt: build?.time,
      },
      jobs: tasks,
      artifacts: outputs,
    };
  },
};
