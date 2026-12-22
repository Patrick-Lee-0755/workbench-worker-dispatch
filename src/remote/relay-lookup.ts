import { lookup as systemLookup } from "node:dns";
import { Resolver } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";

const relayResolver = new Resolver();
relayResolver.setServers(["1.1.1.1", "8.8.8.8"]);

export const relayLookup: LookupFunction = (hostname, options, callback) => {
  if (hostname === "localhost" || isIP(hostname) !== 0) {
    (systemLookup as LookupFunction)(hostname, options, callback);
    return;
  }
  void relayResolver.resolve4(hostname).then((addresses) => {
    if (addresses.length === 0) throw new Error("Relay DNS returned no addresses.");
    if (options.all) {
      callback(null, addresses.map((address) => ({ address, family: 4 })));
    } else {
      callback(null, addresses[0]!, 4);
    }
  }).catch(() => {
    (systemLookup as LookupFunction)(hostname, options, callback);
  });
};

