# Kubernetes deployment

The base deploys one ordered StatefulSet replica. It exposes only port 8080 through a ClusterIP Service; the application binds the admin listener to loopback on port 8081 for `kubectl port-forward` access. `/data` is the only persistent writable mount, while `/tmp` is a bounded memory-backed volume.

## Installation requirements

The base intentionally omits `storageClassName`. Before applying it, ensure the cluster default StorageClass provides encryption at rest or select an encryption-backed StorageClass in an overlay. The PVC contains OAuth credentials and application state and must be backed up and handled as sensitive data.

Create the `openai-oauth-proxy` Secret separately with independent random values of at least 32 characters for `PROXY_TOKEN` and `METRICS_TOKEN`. `base/secret.example.yaml` contains invalid, non-secret markers and is deliberately excluded from `base/kustomization.yaml`.

Clients inside the cluster connect to `http://openai-oauth-proxy.<namespace>.svc.cluster.local:8080/v1` using `Authorization: Bearer <PROXY_TOKEN>`; `METRICS_TOKEN` remains independent for `/metrics`. The base `NetworkPolicy` allows port `8080` ingress from pods in the same namespace and from Prometheus in `monitoring`; patch it in an overlay if clients run in another namespace or require tighter pod selectors.

The base image reference uses the reserved `example.invalid` domain and is intentionally non-pullable. Before installation, image replacement is required: create an overlay `kustomization.yaml` whose `images` entry replaces `example.invalid/openai-oauth-proxy` with a published `repository@sha256` reference, for example:

```yaml
images:
  - name: example.invalid/openai-oauth-proxy
    newName: ghcr.io/OWNER/openai-oauth-proxy
    digest: sha256:PUBLISHED_64_HEX_MANIFEST_DIGEST
```

Render the overlay and verify that no `example.invalid` reference remains. Install with `kubectl apply -k deploy/overlays/production`. Upgrade by replacing the immutable image digest after a verified multiarch build and reapplying. Rollback by restoring the previous digest and reapplying. Use `kubectl port-forward pod/openai-oauth-proxy-0 8081:8081` for device login and logout; never expose port 8081 through a Service.

## Image releases

The applied overlay must always name an explicit published image repository and immutable OCI digest. The release workflow serializes tag releases, refuses to overwrite either final tag, and publishes only immutable version and source SHA tags after scanning and signing the candidate digest; it does not publish a `latest` alias. It builds and publishes both target platforms and validates the published manifest-list digest. Update the production overlay after every image build before applying or releasing the manifests. Never deploy the non-pullable base example, a mutable tag, or an unverified local digest.

## Network egress

The base denies egress other than cluster DNS and TCP 443. App Server requires OpenAI HTTPS access. Plain Kubernetes NetworkPolicy cannot constrain that traffic by hostname, so the base uses broad TCP 443 as a documented fallback. Production installations should replace the fallback with an FQDN-aware CNI policy for the required OpenAI destinations or route HTTPS through a controlled egress proxy.
