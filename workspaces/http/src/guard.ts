import { packageGuard } from '@leyyo/core';

// Imported first by the entry point, so a second copy fails before any of its code runs. Its URL
// lets the texts of src/assets/i18n be found.
packageGuard.register('@leyyo/cqrs-http', import.meta.url);
