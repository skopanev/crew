# Planning workflows

The configured workflow repository supplies the planning graph, prompts and model choices.
Crew runs that graph with the shared Node flow commands.

Start the dashboard with `bun run planner /path/to/config.json`.
Set `workflow` to the required Medulla graph in that configuration.
Set the selection, context, publication policy and concurrency in the same file.

The engine provides input reads, native claims, scoped publication and cleanup.
Use `bun run flow` for internal stages and `bun run mcp` for agent reads.
The launcher supplies `CREW_ENGINE_ROOT` and `CREW_FLOW_STAGES_NODE` for the pinned engine.
See the [command list](../README.md#commands) and [planner guide](../planning-joppa/README.md).
