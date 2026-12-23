# Update a pipeline's YAML CI trigger

Operators can propose `ado_pipeline_update` with `{ "pipelineId": 135, "enableYamlCi": true }` when `pipelines.allowCreate` is enabled. A person approves the normal issue card; the worker applies the stored arguments against the approved definition revision. A follow-up with `actionId` ignores replacement arguments. This needs approval even with `queueStatus: "disabled"` or `"paused"`. Without the new field, existing behavior is unchanged.

After this, pushes will start this pipeline as its YAML allows: branches carrying YAML with a trigger can start it, not only main. The queue must also be enabled; adding this entry does not enable a disabled/paused queue or queue a run itself.

The only new entry sent is:

```json
{ "triggerType": "continuousIntegration", "settingsSourceType": 2 }
```

There are no branch/path filter, batching or other override parameters. `false` or omission does not remove or change triggers. All other trigger entries and definition properties are preserved, except any other explicitly requested updates.

- Existing YAML-owned CI: leave the trigger exactly as returned, report `ciTrigger: "already_yaml_owned"`; a trigger-only request writes no definition. Other approved changes still apply.
- Existing CI override (including missing `settingsSourceType`): refuse the **entire** request with `ci_override`, including any other requested changes. Checked before proposing, during the approval recheck, and on the final definition read before writing. Multiple CI entries are refused if any overrides YAML. Remove overrides separately, then propose again.
- REST string `continuousIntegration` and numeric `2` (also string `"2"`) are recognized; YAML ownership accepts numeric `2` or string `"2"`.
- A changed revision stops the write. After applying, a GET checks whether a YAML-owned CI entry is present: `ciTriggerKept: true` confirms it; `false` warns it was not kept (or became an override); `null` warns read-back failed and retention is unknown. A new entry is reported as `ciTrigger: "added"` only when read-back confirms it; otherwise it is `"add_requested"`. Read-back does not retry the update or roll back other approved changes.

## Official contract and verification limits

- [Build Definitions — Update, REST 7.1](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/definitions/update?view=azure-devops-rest-7.1): full definition PUT, `triggers` is `BuildTrigger[]`; `BuildTrigger` documents `triggerType`. `DefinitionTriggerType.continuousIntegration` means a build should start for each changeset. The revision is required to match the existing definition when updating.
- [Microsoft REST 7.1 specification](https://github.com/MicrosoftDocs/vsts-rest-api-specs/blob/master/specification/build/7.1/build.json): `ContinuousIntegrationTrigger` extends `BuildTrigger`, with integer `settingsSourceType`, and properties including `branchFilters`, `pathFilters` and `batchChanges`. Neither trigger schema declares a `required` list. No `branchFilters: []` or other additional property is documented as required. The rendered Update page only shows the base trigger, not these derived properties.
- [Microsoft's Node SDK BuildInterfaces](https://github.com/microsoft/azure-devops-node-api/blob/master/api/interfaces/BuildInterfaces.ts): numeric `DefinitionTriggerType.ContinuousIntegration = 2`; CI properties including `settingsSourceType` and `branchFilters` are optional. [Microsoft's ContinuousIntegrationTrigger reference](https://learn.microsoft.com/en-us/javascript/api/azure-devops-extension-api/continuousintegrationtrigger) also lists `settingsSourceType` as a number, without explaining its values.

These sources establish the shape, but **do not document the meaning of `settingsSourceType: 2`**, nor guarantee that every deployed Azure DevOps version accepts the minimal two-property entry. YAML ownership value `2` is the requested behavior, not a meaning established by that REST reference. The implementation sends only those two properties (no empty or non-empty filters); fake-ADO tests verify that exact payload and retention reporting. No live Azure DevOps definition was touched to test runtime requirements. If a deployment requires additional properties, that remains unverified; read-back failures or dropped entries are reported rather than claimed as successful CI enablement.

## Installing

This change targets plugin version **0.18.3**. After review and merge, a maintainer must build/package and distribute this version (or a later reconciled version if other changes bump it), then update/reload the plugin in the host so its new manifest/tool schema and worker are loaded. For a local checkout, `npm ci && npm run build`, then the existing `paperclipai plugin install --local <path>` workflow applies. This PR does not publish, install, or modify any pipeline. Existing role, pipeline switch and Azure DevOps Edit build pipeline permissions still apply; no new permission or migration is needed.
