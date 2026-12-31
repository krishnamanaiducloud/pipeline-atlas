# Pipeline Atlas profiles

See the [installer and required Secrets](../README.md). Run `bash profiles/install.sh --list` from the chart directory. Combine one platform with single or multi. The multi profile needs atlas-postgres with DATABASE_URL. Use deploy-external-postgres to persist a single instance. Add deploy-demo only in an isolated development namespace.

Available overlays:

- `kubernetes.yaml` — standard Ingress.
- `openshift.yaml` — native OpenShift Route and restricted-v2-compatible pod settings.
- `rancher.yaml` — nginx Ingress.
- `eks.yaml` — AWS Load Balancer Controller Ingress.
- `kind.yaml` — internal ClusterIP and one replica for local clusters.
- `k3s.yaml` — Traefik Ingress.
- `istio.yaml` — Istio VirtualService with `/pipeline-atlas` path routing.
