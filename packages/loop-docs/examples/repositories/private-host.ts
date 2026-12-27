import { defineRepository } from '@kitman-sh/sdk/repository'

// #region private-host
export default defineRepository({
  network: ['github.com', { host: 'db.internal', private: true }, { host: '10.0.0.4:5432', private: true }]
})
// #endregion
