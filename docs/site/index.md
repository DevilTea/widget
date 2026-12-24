---
layout: home

hero:
  name: DevilTea Widget
  text: Renderer-agnostic widget composition with a Vue adapter and a read-only Inspector
  tagline: Typed plugin contracts, immutable blueprints, revisioned documents, runtime semantics, a read-only Inspector, and a dedicated interactive Lab.
  actions:
    - theme: brand
      text: Core documentation
      link: /packages/widget-core
    - theme: alt
      text: Open Widget Lab
      link: /lab/
      target: _self
    - theme: alt
      text: View on GitHub
      link: https://github.com/DevilTea/widget

features:
  - title: Renderer-agnostic core
    details: Widget plugins, systems, blueprints, documents, runtime semantics, watchers, diagnostics, and readonly inspection.
    link: /packages/widget-core
  - title: Thin Vue integration
    details: A renderer registry and lazy Vue-native projections over the authoritative core runtime.
    link: /packages/widget-vue
  - title: Read-only Inspector
    details: A versioned Inspector protocol, client, DOM agent, and transports for observing a running widget tree without changing it (0.x experimental).
    link: /packages/widget-inspector
  - title: Documentation generator
    details: Docs objects for a Vite app, JSON Schemas, a converter for a model's output, and Agent Skills, generated from a System's types and its plugins' builder docs.
    link: /packages/widget-docs-generator
  - title: Interactive Lab
    details: Authoring workbench, preview, inspectors, dependency graph, implementation explorer, and product-shaped showcases.
    link: /lab/
    target: _self
  - title: Migration guides
    details: One guide per minor line, each change with how to detect it, a search that finds it, and what to do.
    link: /migration/
---
