# 0.0.29 release controls

Provider mutations are off by default. The server checks the native record, project allowlist, role, input choices, separate HTTPS write connection and PostgreSQL reservation. Provider redirects are not followed for writes. No operational writes are available for simulated or imported records. Browser verification uses isolated provider fixtures. Live provider permissions are deployment-specific.

The signed-repository exception for KSV-0125 is limited to the existing Pipeline Atlas Docker Hub repository after signature verification. Keep the Medium policy finding visible. Check each new image for vulnerabilities separately. The versioned notes below describe earlier artifacts.

# Pipeline Atlas 0.0.28 candidate security review

December 31, 2026. Local verification only. Both production and debug images have a shell-free runtime. The final copy sets explicit read and traversal permissions for an arbitrary non-root UID. The Kubernetes chart sets 65532 for the pod UID and GID and delegates identity to OpenShift admission on that platform. Workloads set the release namespace explicitly. Use a dedicated namespace.

Trivy KSV-0125 remains visible at Medium severity. The chart uses the existing publisher repository docker.io/mohankrishna999/pipeline-atlas. This registry trust check is separate from image CVE detection. Keep the finding visible. Check the deployment policy, verify the release signature with the pinned public key and compare the selected digest against the approved release before production use. No scanner trust override or suppression was added. The local validation images are unsigned.

The image inventory includes the PostgreSQL driver. Atlas does not use embedded SQLite. Node starts with its SQLite module disabled. A zero-result scan does not prove the absence of undiscovered defects.

# Security review for pipeline-atlas-helm 0.0.26

Automated release evidence review on December 30, 2026. Recheck by January 28, 2027. No human attestation or suppression is implied. Original reports and CycloneDX inventories are retained in local release evidence.

## prod1

Manifest `sha256:5b6394191f9f65b7674eb78b67b2b36d249aeecddd02c200542a9ab19720cb65`. Trivy 0.77.0 at 2026-12-30T12:21:30.762546065-06:00 with database 2026-12-29T19:07:49.010187878Z found [0, 0, 0] (vulnerability, misconfiguration, secret). Grype 0.124.0 at 2026-12-30T12:21:38.320389929-06:00 with database 2026-12-30T06:20:26Z reported [0, 0, 0] (image, SBOM, all layers). CycloneDX has 647 components.

## dev1

Manifest `sha256:c34230f55dc98bf2541f45598be815424bf59df307d4b85b4e8e0bd058658583`. Trivy 0.77.0 at 2026-12-30T12:21:45.536840324-06:00 with database 2026-12-29T19:07:49.010187878Z found [0, 0, 0] (vulnerability, misconfiguration, secret). Grype 0.124.0 at 2026-12-30T12:21:54.346936844-06:00 with database 2026-12-30T06:20:26Z reported [0, 0, 0] (image, SBOM, all layers). CycloneDX has 647 components.

## Chart and source checks

Unfiltered Trivy chart findings include KSV-0020, KSV-0021, KSV-0110, KSV-0125. KSV-0125 flags the publisher’s Docker Hub repository. The release procedure requires checking the manifest against the published Cosign key. No trust list or scanner defaults were changed.

KSV-0020 and KSV-0021 flag unspecified numeric IDs. The charts allow a platform-assigned identity. The live test uses non-root processes. Restrict admitted UIDs and GIDs through the namespace policy where required.

KSV-0110 reflects rendering into the default namespace. Live tests install in a named namespace.
