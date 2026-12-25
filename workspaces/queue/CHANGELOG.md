# Changelog

## 2.0.20 (2026-12-25)

cqrs: a reply names its command and is tried again without running the handler twice

## 2.0.19 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.18 (2026-12-14)

Handlers get the call's signal in CqrsReceived; a queue worker without authorize is warned about (cqrs-2)
