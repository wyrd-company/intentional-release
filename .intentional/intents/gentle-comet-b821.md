---
release-chain: major
---

Trace releases with OpenTelemetry. With otel_tracing, otel-trace.yml sends each completed release, promotion and abandonment to your collector as one trace, and your build, smoke and hook code can add spans. A collector that is down never holds or fails a release.
