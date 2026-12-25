# Changelog

## 2.0.18 (2026-12-25)

the controller states hasOwnSecurity: it decides itself who may call it, in a bundle too

## 2.0.17 (2026-12-25)

cqrs: a reply names its command and is tried again without running the handler twice

## 2.0.16 (2026-12-14)

Handlers get the call's signal in CqrsReceived; a queue worker without authorize is warned about (cqrs-2)
