# Changelog

## 2.0.24 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.23 (2026-12-28)

raise the floors of the leyyo ranges to the versions the code needs

## 2.0.22 (2026-12-28)

CqrsCommand, CqrsQuery and their registries carry the area in their names (common-2286); leyyo extract in the hints (cli-1087)

## 2.0.21 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.20 (2026-12-25)

cqrs: a reply names its command and is tried again without running the handler twice

## 2.0.19 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.18 (2026-12-14)

Handlers get the call's signal in CqrsReceived; a queue worker without authorize is warned about (cqrs-2)
