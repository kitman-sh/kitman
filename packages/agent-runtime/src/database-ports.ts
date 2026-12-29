/** The ports the common databases are reached on, which speak a protocol of their own. A port that also serves HTTP is not one. */
const databasePorts: ReadonlyMap<number, string> = new Map([
  [1433, 'SQL Server'],
  [1521, 'Oracle'],
  [2484, 'Oracle'],
  [3050, 'Firebird'],
  [3306, 'MySQL'],
  [5432, 'PostgreSQL'],
  [6379, 'Redis'],
  [6380, 'Redis'],
  [6432, 'PostgreSQL'],
  [7687, 'Neo4j'],
  [9042, 'Cassandra'],
  [11211, 'Memcached'],
  [26257, 'CockroachDB'],
  [27017, 'MongoDB'],
  [27018, 'MongoDB'],
  [27019, 'MongoDB'],
  [33060, 'MySQL']
])

/** The database that `port` is known for, if any. */
export const databaseAt = (port: number) => databasePorts.get(port)
