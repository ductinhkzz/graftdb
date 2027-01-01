import { types, type CustomTypesConfig } from 'pg';

const DATE_OID = 1082;
const TIMESTAMP_OID = 1114;
const TIMESTAMPTZ_OID = 1184;

const RAW_STRING_OIDS = new Set([DATE_OID, TIMESTAMP_OID, TIMESTAMPTZ_OID]);

const identityParser = (value: string): string => value;

/**
 * Pool-local `pg` type parser config that keeps DATE/TIMESTAMP/TIMESTAMPTZ as raw wire strings
 * so pulls are timezone-independent and byte-for-byte deterministic across machines.
 */
export const PG_DETERMINISTIC_TYPES: CustomTypesConfig = {
  getTypeParser: (id, format) => {
    if (format !== 'binary' && RAW_STRING_OIDS.has(id)) {
      return identityParser;
    }
    return types.getTypeParser(id, format);
  },
};
