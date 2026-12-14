import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  MissingDataDirError: "resource://gre/modules/OuinetProcess.sys.mjs",
  MissingOuinetBinaryError: "resource://gre/modules/OuinetProcess.sys.mjs",
  OuinetStartupError: "resource://gre/modules/OuinetProcess.sys.mjs",
  OuinetLauncherUtil: "resource://gre/modules/OuinetLauncherUtil.sys.mjs",
  OuinetProcess: "resource://gre/modules/OuinetProcess.sys.mjs",
  AppConstants: "resource://gre/modules/AppConstants.sys.mjs",
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
  NavigationBlocker: "resource://gre/modules/NavigationBlocker.sys.mjs",
});

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";
XPCOMUtils.defineLazyServiceGetters(lazy, {
  certDB: [
    "@mozilla.org/security/x509certdb;1",
    Ci.nsIX509CertDB,
  ],
  certOverrideService: [
    "@mozilla.org/security/certoverride;1",
    Ci.nsICertOverrideService,
  ],
});

// keep OuinetPrefs in sync with connectionPane.inc.xhtml
export const OuinetPrefs = Object.freeze({
  browser_log_level: "ceno.browser.log_level",

  quickstart: "ceno.network.quickstart",
  headless: "ceno.network.headless",
  bridge: "ceno.network.bridge",

  origin_access: "ceno.network.origin_access",
  proxy_access: "ceno.network.proxy_access",
  injector_access: "ceno.network.injector_access",
  distributed_cache: "ceno.network.distributed_cache",

  logging_level: "ceno.network.logging_level",
  metrics: "ceno.network.metrics",

  // doh: "network.trr.mode",
  doh: "ceno.network.doh_mode",

  udp_mux_port: "ceno.network.udp_mux_port",
  udp_mux_port_random: "ceno.network.udp_mux_port_random",
});
const OuinetPrefsBranch = Services.prefs.getBranch("ceno.network.");

export const DNS_Mode_DoH_Fallback_to_Plain = 2;
export const DNS_Mode_DoH = 3;
export const DNS_Mode_Plain = 5;

ChromeUtils.defineLazyGetter(lazy, "logger", () =>
  console.createInstance({
    maxLogLevelPref: OuinetPrefs.browser_log_level,
    prefix: "CenoNetwork",
  })
);

const Secrets = Object.freeze({
  proxy_guid_pref: "ceno.secrets.proxy_guid",
  proxy_realm: "Ouinet injector",

  frontend_guid_pref: "ceno.secrets.frontend_guid",
  frontend_realm: "Ouinet client frontend",
});

export const InternetStatus = Object.freeze({
  Unknown: -1,
  Offline: 0,
  Online: 1,
});

// Keep OuinetStages in sync with aboutCenoHome.js and ouinetConnectTitlebarStatus.js
export const OuinetStages = Object.freeze({
  Init: "Init",
  StartingProcess: "StartingProcess",
  ConnectingToNetwork: "ConnectingToNetwork",
  Connected: "Connected",
  Degraded: "Degraded",
  Exiting: "Exiting",
  Restarting: "Restarting",
  Exited: "Exited",
  Error: "Error",
});

export const CenoNetworkTopics = Object.freeze({
  StateChange: "cenonetwork:state-change",
  Connect: "cenonetwork:connect",
  Cancel: "cenonetwork:cancel",
});

function randomString(length) {
  const dict = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const dlen = dict.length;

  const values = new Uint8Array(length);
  crypto.getRandomValues(values);

  let result = '';
  for (const randuint of values) {
    result += dict.charAt(randuint % dlen);
  }

  return result;
}

function getOrCreateGuid(prefName) {
  let guid = Services.prefs.getStringPref(prefName, "");
  if (!guid) {
    guid = Services.uuid.generateUUID().toString();
    Services.prefs.setStringPref(prefName, guid);
  }
  return guid;
}

class _CenoNetwork {
  #ouinetStage = OuinetStages.Init;
  #internetStatus = InternetStatus.Unknown;
  #ouinetProcess = null;
  #connectionId = 0;

  #credentials = {
    proxy_user: 'ceno',
    proxy_password: null,
    frontend_user: 'ceno',
    frontend_password: null,
    basic_auth: null,
    frontend_csrf: null,
    ouinet_cert: null,
  }
  #endpoints = {
    proxy: null,
    frontend_tcp: null,

    frontend_get_api_status: '/api/status',
    frontend_set_value: '/',

    frontend_metrics_set_key: '/api/metrics/set_key_value',
  }

  #metricsRegion = Services.OuinetNativeHelpers.region;
  #metricsTimezone = Services.OuinetNativeHelpers.timezone;
  #metricsRecordId = undefined;

  // Some state values need to survive network client restart
  #ouinetState = {
    connection_was_made: false,
    blocked_by_firewall: false,
    errors: {
      firewall: false,
    },
  };
  // Other state values should be recreated for each connection
  #initOuinetState() {
    this.#ouinetState.local_cache_size = undefined;

    this.#ouinetState.upnp = undefined;
    this.#ouinetState.local_udp = undefined;
    this.#ouinetState.public_udp = undefined;

    this.#ouinetState.errors.failed_to_start = false;
    this.#ouinetState.errors.failed_to_start_show_log = false;
    this.#ouinetState.errors.failed_to_start_suggest_logging = false;
    this.#ouinetState.errors.udp_mux_port_mismatch = false;
    this.#ouinetState.udp_mux_port_actual = 0;
    this.#ouinetState.udp_mux_port_requested = 0;

    this.#ouinetState.personal_unreachable = !Services.prefs.getBoolPref(OuinetPrefs.origin_access) && !Services.prefs.getBoolPref(OuinetPrefs.proxy_access);
    this.#ouinetState.public_unreachable = !Services.prefs.getBoolPref(OuinetPrefs.origin_access) && !Services.prefs.getBoolPref(OuinetPrefs.injector_access) && !Services.prefs.getBoolPref(OuinetPrefs.distributed_cache);
  }

  CenoNetworkState() {
    let res = structuredClone(this.#ouinetState);
    res['ouinetStage'] = this.#ouinetStage;
    res['internetStatus'] = this.#internetStatus;
    const logfile = lazy.OuinetLauncherUtil.getOuinetFile("logfile", false);
    const loggingLevel = Services.prefs.getStringPref(OuinetPrefs.logging_level);
    res['logfile'] = loggingLevel !== "disabled" && logfile.exists() ? logfile.path : false;
    return res;
  }

  #sendNotifications() {
    Services.obs.notifyObservers(this.CenoNetworkState(), CenoNetworkTopics.StateChange);
    if (
      this.#ouinetStage === OuinetStages.Degraded ||
      this.#ouinetStage === OuinetStages.Connected
    ) {
      this.#extensionOnConnect();
    } else {
      this.#extensionOnDisconnect();
    }
  }

  #setOuinetStage(newStageName, sendNotifications) {
    if (this.#ouinetStage === newStageName) {
      return;
    }

    if (newStageName === OuinetStages.Connected || newStageName === OuinetStages.Degraded) {
      this.#ouinetState.connection_was_made = true;
      if (this.#ouinetState.blocked_by_firewall) {
        this.#ouinetState.errors.firewall = true;
      }
    }

    this.#ouinetStage = newStageName;
    if (sendNotifications) {
      this.#sendNotifications();
    }

    switch (newStageName) {
      case OuinetStages.Exited:
      case OuinetStages.Error:
        this.#allowDirectNavigation();
        break;
      case OuinetStages.Connected:
      case OuinetStages.Degraded:
        // Navigation is unblocked in #extensionOnConnect()
        break;
      default:
        lazy.NavigationBlocker.pause();
        break;
    }
  }

  #allowNavigation() {
    lazy.NavigationBlocker.unlockPause();
    lazy.NavigationBlocker.resume();
  }
  #directNavigationPending = false;
  #allowDirectNavigation() {
    this.#directNavigationPending = true;
    this.#finishDirectNavigationWhenReady()
 }
 async #finishDirectNavigationWhenReady() {
    if (!this.#directNavigationPending) {
      return;
    }
    if (this.#extensionCallbacks.onDisconnect === null) {
      return;
    }
    try {
      const disconnectOperation = this.#extensionOnDisconnect();
      if (disconnectOperation !== null) {
        await disconnectOperation;
      }
    } catch (e) {
      this.#directNavigationPending = false;
      return;
    }
    if (this.#directNavigationPending && (
      this.#ouinetStage === OuinetStages.Init ||
      this.#ouinetStage === OuinetStages.Exited ||
      this.#ouinetStage === OuinetStages.Error
    )) {
      this.#directNavigationPending = false;
      this.#allowNavigation();
    }
 }

  // init() is called by OuinetStartupService
  async init() {
    this.#initOuinetState();
    lazy.NavigationBlocker.pause(true);
    if (!Services.prefs.prefHasUserValue(OuinetPrefs.doh) && this.#metricsRegion[1] === "R" && this.#metricsRegion[0] === "I") {
      Services.prefs.getDefaultBranch("").setIntPref(OuinetPrefs.doh, DNS_Mode_Plain);
    }

    OuinetPrefsBranch.addObserver("", this);

    await this.#loadOuinetCredentials();
    try {
      Services.OuinetNativeHelpers.MonitorFirewall(
        lazy.OuinetLauncherUtil.getOuinetFile("client", false).path,
        this,
        Services.prefs.getBoolPref(OuinetPrefs.udp_mux_port_random) ? 65535 : Services.prefs.getIntPref(OuinetPrefs.udp_mux_port)
      );
    } catch (e) { lazy.logger.error(e); }

    try {
      Services.OuinetNativeHelpers.MonitorNetworkStatus(this);
    } catch (e) { lazy.logger.error(e); }

    if (lazy.OuinetProcess.pidExists()) {
      lazy.logger.debug('Trying to inherit previous Ceno Network Connection');
      const connectionId = Number(++this.#connectionId);

      this.#ouinetProcess = new lazy.OuinetProcess((exitCode) => { this.#onOuinetExit(connectionId, exitCode); });
      this.#ouinetProcess.inherit();

      const quickstart = Services.prefs.getBoolPref(OuinetPrefs.quickstart);
      if (await this.#connectToOuinet(connectionId)) {
        if (connectionId !== this.#connectionId) {
          lazy.logger.debug("Abandoning cancelled connection attempt");
          return;
        }
        lazy.logger.info('Endpoints found, inheriting previous Ceno Network Connection');
        this.#setOuinetStage(OuinetStages.ConnectingToNetwork, true);

        // noinspection ES6MissingAwait
        this.#pollApiStatus(connectionId);
      } else {
        lazy.logger.debug('Endpoints unavailable, cannot inherit previous Ceno Network Connection. Terminating previous process');
        const afterExit = () => {
          if (quickstart) {
            lazy.logger.debug("Quickstart enabled");
            this.connect();
          } else {
            lazy.logger.debug(
              "Cannot inherit Ouinet process and quickstart is disabled; " +
              "allowing direct navigation"
            );
            this.#allowDirectNavigation();
          }
        };
        if (this.#ouinetProcess !== null) {
          this.#setOuinetStage(OuinetStages.Exiting, true);
          this.#executeAfterOuinetExits(afterExit);
          this.#ouinetProcess.stop();
        } else {
          afterExit();
        }
      }
    } else if (Services.prefs.getBoolPref(OuinetPrefs.quickstart)) {
      lazy.logger.debug('Quickstart enabled');
      this.connect();
    } else {
      lazy.logger.debug(
        "No Ouinet process to inherit and quickstart is disabled; " +
        "allowing direct navigation"
      );
      this.#allowDirectNavigation();
    }
  }

  uninit() {
    OuinetPrefsBranch.removeObserver("", this);
    if (!Services.prefs.getBoolPref(OuinetPrefs.headless)) {
      this.cancel();
    }
    this.#unloadOuinetCertificate();
  }

  async #getFromOuinetFrontend(url, frontend_tcp_endpoint = null) {
    if (frontend_tcp_endpoint === null) {
      frontend_tcp_endpoint = this.#endpoints.frontend_tcp;
    }
    return fetch(frontend_tcp_endpoint + url, {
      method: "GET",
      headers: { Authorization: this.#credentials.basic_auth },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
  }

  async #ouinetPostRequest(body) {
    body['csrf'] = this.#credentials.frontend_csrf;
    return fetch(
      this.#endpoints.frontend_tcp + this.#endpoints.frontend_set_value, {
        method: "POST",
        headers: {
          Authorization: this.#credentials.basic_auth,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(body).toString(),
        credentials: "omit",
        cache: "no-store",
    });
  }

  async #connectToOuinet(connectionId, storeCredentials = false) {
    const endpoints_file = lazy.OuinetLauncherUtil.getOuinetFile("endpoints.json", false);
    if (!endpoints_file.exists()) {
      lazy.logger.info("endpoints.json does not exist");
      return false;
    }
    const cacert_file = lazy.OuinetLauncherUtil.getOuinetFile("cacert", false);
    if (!cacert_file.exists()) {
      lazy.logger.info("certificate file does not exist");
      return false;
    }

    let proxy_endpoint = null;
    let frontend_endpoint = null;
    let frontend_endpoint_parsed = null;
    let ouinet_cert = null;

    try {
      const endpoints_json = await IOUtils.readJSON(endpoints_file.path);
      if (!endpoints_json.proxy_endpoint || !endpoints_json.frontend_tcp_endpoint) {
        lazy.logger.error("endpoints.json is malformed: ", endpoints_json);
        return false;
      }
      proxy_endpoint = endpoints_json.proxy_endpoint;
      frontend_endpoint = 'https://' + endpoints_json.frontend_tcp_endpoint;
      frontend_endpoint_parsed = Services.io.newURI(frontend_endpoint);

      const pem = await IOUtils.readUTF8(cacert_file.path);
      const pem_match = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
      if (!pem_match) {
        lazy.logger.error(`No PEM certificate found in ${cacert_file.path}`);
        return false;
      }
      lazy.logger.debug("Installing Ouinet's certificate");
      ouinet_cert = lazy.certDB.addCertFromBase64(pem_match[1].replace(/\s+/g, ""), "CT,,");
      lazy.certOverrideService.rememberValidityOverride(frontend_endpoint_parsed.asciiHost, frontend_endpoint_parsed.port, {}, ouinet_cert, true);

      lazy.logger.debug("Obtaining Ouinet's CSRF token");
      const status_response = await this.#getFromOuinetFrontend(this.#endpoints.frontend_get_api_status, frontend_endpoint);
      const api_status = await status_response.json();
      if (!api_status.csrf) {
        throw new Error("API response malformed: Missing CSRF token");
      }
      this.#credentials.frontend_csrf = api_status.csrf;
    } catch (e) {
      lazy.logger.error(e);
      if (ouinet_cert) {
        lazy.certDB.deleteCertificate(ouinet_cert);
      }
      if (frontend_endpoint_parsed) {
        lazy.certOverrideService.clearValidityOverride(frontend_endpoint_parsed.asciiHost, frontend_endpoint_parsed.port, {});
      }
      return false;
    }

    this.#credentials.ouinet_cert = ouinet_cert;
    this.#endpoints.proxy = proxy_endpoint;
    this.#endpoints.frontend_tcp = frontend_endpoint;
    lazy.logger.debug("Connection to Ouinet successful");
    if (storeCredentials) {
      try {
        const frontendOrigin = frontend_endpoint_parsed.prePath;
        const proxyOrigin = Services.io.newURI(
          proxy_endpoint.includes("://") ? proxy_endpoint : `https://${proxy_endpoint}`
        ).prePath;
        await Promise.all([
          this.#storeSecret(
            this.#credentials.proxy_user,
            this.#credentials.proxy_password,
            Secrets.proxy_realm,
            getOrCreateGuid(Secrets.proxy_guid_pref),
            proxyOrigin,
            connectionId
          ),
          this.#storeSecret(
            this.#credentials.frontend_user,
            this.#credentials.frontend_password,
            Secrets.frontend_realm,
            getOrCreateGuid(Secrets.frontend_guid_pref),
            frontendOrigin,
            connectionId
          ),
        ]);
      } catch (e) {
        lazy.logger.error("Failed to store Ouinet credentials: ", e);
      }
    }
    return true;
  }

  #unloadOuinetCertificate() {
    if (this.#credentials.ouinet_cert) {
      try {
        lazy.certDB.deleteCertificate(this.#credentials.ouinet_cert);
      } catch (e) {
        lazy.logger.error("Failed to unload Ouinet's TLS certificate: ", e);
      }
      this.#credentials.ouinet_cert = null;
    }
    if (this.#endpoints.frontend_tcp) {
      try {
        const url = Services.io.newURI(this.#endpoints.frontend_tcp);
        lazy.certOverrideService.clearValidityOverride(url.asciiHost, url.port, {});
      } catch (e) {
        lazy.logger.error("Failed to clear frontend TLS override: ", e);
      }
      this.#endpoints.frontend_tcp = null;
    }
  }

  // Any API update should immediatelly be followed by #pollApiStatus.
  // This is why there's 2 places which resolve the #pollApiStatus's timeout:
  // 1: the loop in #pollApiStatus itself
  // 2: after setting value in setValueInAPI
  #apiPollTimeoutResolveData = {
    did_resolve: true,
    resolver: null,
    timeout: null,
  };
  #apiPollTimeoutResolver() {
    if (!this.#apiPollTimeoutResolveData.did_resolve && this.#apiPollTimeoutResolveData.resolver) {
      this.#apiPollTimeoutResolveData.did_resolve = true;
      this.#apiPollTimeoutResolveData.resolver();
      clearTimeout(this.#apiPollTimeoutResolveData.timeout);
    }
  }

  async #pollApiStatus(connectionId) {
    const interval_startup = 1000;
    const interval_runtime = 1000;
    const offlineTimeAllowed = 2100;
    let restartTimeout = null;
    while (
      connectionId === this.#connectionId && (
      this.#ouinetStage === OuinetStages.ConnectingToNetwork ||
      this.#ouinetStage === OuinetStages.Degraded ||
      this.#ouinetStage === OuinetStages.Connected
    )) {
      try {
        const response = await this.#getFromOuinetFrontend(this.#endpoints.frontend_get_api_status);
        const json = await response.json();
        if (restartTimeout !== null) {
          clearTimeout(restartTimeout);
          restartTimeout = null;
        }
        if (connectionId !== this.#connectionId) {
          return;
        }
        this.#ouinetState.local_cache_size = json.local_cache_size;
        this.#ouinetState.upnp = json.is_upnp_active;
        this.#ouinetState.local_udp = json.local_udp_endpoints.join(', ');
        this.#ouinetState.public_udp = json.public_udp_endpoints.join(', ');

        if (json.local_udp_endpoints.length >= 1) {
          const ep = json.local_udp_endpoints[0].split(':');
          if (ep.length === 2) {
            const portNum = parseInt(ep[1], 10);
            if (portNum !== 0) {
              if (this.#ouinetState.udp_mux_port_actual !== portNum) {
                Services.OuinetNativeHelpers.ModifyFirewallMonitorPort(portNum);
                const udp_mux_port = Services.prefs.getIntPref(OuinetPrefs.udp_mux_port);
                this.#ouinetState.errors.udp_mux_port_mismatch = !Services.prefs.getBoolPref(OuinetPrefs.udp_mux_port_random)
                  && udp_mux_port != portNum;
                this.#ouinetState.udp_mux_port_requested = udp_mux_port;
                this.#ouinetState.udp_mux_port_actual = portNum;
              }
            }
          }
        }
        if (json.state === 'started') {
          this.#setOuinetStage(OuinetStages.Connected, false);
        }
        else if (json.state === 'degraded') {
          this.#setOuinetStage(OuinetStages.Degraded, false);
        }
        this.#sendNotifications();

        if (this.#metricsRecordId !== json.current_metrics_record_id && json.metrics_enabled) {
          this.#metricsRecordId = json.current_metrics_record_id;

          try {
            await this.#sendMetrics('APP_VERSION', lazy.AppConstants.BASE_BROWSER_VERSION);
            if (this.#metricsRegion) {
              await this.#sendMetrics('NETWORK_COUNTRY', this.#metricsRegion);
              await this.#sendMetrics('NETWORK_COUNTRY_CONFIDENCE', "1");
            }
            await this.#sendMetrics('TIMEZONE', this.#metricsTimezone);
            await this.#sendMetrics('BRIDGE_OPT_IN', this.#ouinetState.bridge ? "true" : "false");
          } catch (e) {
            lazy.logger.error('Metrics failed: ', e);
          }
        }
      } catch (e) {
        lazy.logger.error('Failed to get ouinet API status', e);
        if (
          this.#ouinetStage === OuinetStages.Connected ||
          this.#ouinetStage === OuinetStages.Degraded
        ) {
          if (lazy.OuinetLauncherUtil.getOuinetFile("exit_cookie", false).exists()) {
            this.#setOuinetStage(OuinetStages.Exiting);
            this.#initOuinetState();
            this.#sendNotifications();
          } else if(restartTimeout === null) {
            restartTimeout = setTimeout(() => {
              lazy.logger.error("Restarting stuck network client");
              this.#restart(connectionId);
            }, offlineTimeAllowed);
          }
        }
      }

      const poll_interval = this.#ouinetStage !== OuinetStages.Connected ? interval_startup : interval_runtime;
      await new Promise(resolve => {
        this.#apiPollTimeoutResolveData.did_resolve = false;
        this.#apiPollTimeoutResolveData.resolver = resolve;
        this.#apiPollTimeoutResolveData.timeout = setTimeout(() => this.#apiPollTimeoutResolver(), poll_interval);
      });
    }
  }

  async #sendMetrics(key, value) {
    const body = { record_id: this.#metricsRecordId };
    body[key] = value;
    return this.#ouinetPostRequest(body);
  }

  async #restartIfRunning() {
    const connectionId = this.#connectionId;
    while (
      connectionId === this.#connectionId && (
      this.#ouinetStage === OuinetStages.ConnectingToNetwork ||
      this.#ouinetStage === OuinetStages.StartingProcess
    )) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (
      this.#ouinetStage === OuinetStages.Connected ||
      this.#ouinetStage === OuinetStages.Degraded
    ) {
      this.#restart(connectionId);
    }
  }

  async #waitForProcessToSettle() {
    while (
      this.#ouinetStage === OuinetStages.Restarting ||
      this.#ouinetStage === OuinetStages.Exiting ||
      this.#ouinetStage === OuinetStages.ConnectingToNetwork ||
      this.#ouinetStage === OuinetStages.StartingProcess
    ) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  async #setValueInAPI(element_id, newValue) {
    const connectionId = this.#connectionId;
    while (
      connectionId === this.#connectionId && (
      this.#ouinetStage === OuinetStages.ConnectingToNetwork ||
      this.#ouinetStage === OuinetStages.StartingProcess
    )) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (
      connectionId === this.#connectionId && (
      this.#ouinetStage === OuinetStages.Connected ||
      this.#ouinetStage === OuinetStages.Degraded
    )) {
      try {
        lazy.logger.debug(`setValueInAPI ${element_id}=${newValue}`);
        const body = {};
        body[element_id] = newValue;
        const res = await this.#ouinetPostRequest(body);
        lazy.logger.debug(res);
        this.#apiPollTimeoutResolver();
      } catch (e) {
          lazy.logger.error(`Failed to set ${element_id}=${newValue} in Ouinet API`, e);
      }
    }
  }

  // Enabling/disabling proxy and configuring authentication is performed in the extension
  #extensionCallbacks = {
    onConnect: null,
    onConnectCalled: false,
    onDisconnect: null,
    onDisconnectCalled: false,
    onDisconnectPromise: null,
  }
  #extensionOnConnect() {
    if (
      this.#extensionCallbacks.onConnect !== null &&
      !this.#extensionCallbacks.onConnectCalled
    ) {
      const connectionId = this.#connectionId;
      const onConnect = this.#extensionCallbacks.onConnect;

      const proxy = this.#endpoints.proxy;
      const proxyUser = this.#credentials.proxy_user;
      const proxyPassword = this.#credentials.proxy_password;

      this.#extensionCallbacks.onConnectCalled = true;

      Promise.resolve()
        .then(() => onConnect(proxy, proxyUser, proxyPassword))
        .then(() => {
          if (connectionId === this.#connectionId && (
            this.#ouinetStage === OuinetStages.Connected ||
            this.#ouinetStage === OuinetStages.Degraded
          )) {
            this.#allowNavigation();
          }
        })
        .catch(e => {
          lazy.logger.error("Failed to configure Ouinet proxy; disconnecting", e);
          if (connectionId !== this.#connectionId || (
            this.#ouinetStage !== OuinetStages.Connected &&
            this.#ouinetStage !== OuinetStages.Degraded
          )) {
            return;
          }
          this.#executeAfterOuinetExits(() => {
            this.#allowDirectNavigation();
          });
          this.cancel();
        });
    }
    this.#extensionCallbacks.onDisconnectCalled = false;
    this.#extensionCallbacks.onDisconnectPromise = null;
  }
  async RegisterExtensionOnConnectCallback(onConnectCallback) {
    this.#extensionCallbacks.onConnect = onConnectCallback;
    if (
      this.#ouinetStage === OuinetStages.Degraded ||
      this.#ouinetStage === OuinetStages.Connected
    ) {
      this.#extensionOnConnect();
    }
  }
  async UnregisterExtensionOnConnectCallback() {
    this.#extensionCallbacks.onConnect = null;
  }

  #extensionOnDisconnect() {
    this.#extensionCallbacks.onConnectCalled = false;
    if (this.#extensionCallbacks.onDisconnectPromise !== null) {
      return this.#extensionCallbacks.onDisconnectPromise;
    }

    const onDisconnect = this.#extensionCallbacks.onDisconnect;
    if (onDisconnect === null) {
      return null;
    }

    this.#extensionCallbacks.onDisconnectCalled = true;

    const promise = Promise.resolve().then(() => onDisconnect());
    this.#extensionCallbacks.onDisconnectPromise = promise;

    promise.catch(e => {
      lazy.logger.error("Failed disable Ouinet proxy", e);
    })
    return promise;
  }
  async RegisterExtensionOnDisconnectCallback(onDisconnectCallback) {
    this.#extensionCallbacks.onDisconnect = onDisconnectCallback;
    if (
      this.#ouinetStage !== OuinetStages.Degraded &&
      this.#ouinetStage !== OuinetStages.Connected
    ) {
      this.#extensionOnDisconnect();
    }
    this.#finishDirectNavigationWhenReady();
  }
  async UnregisterExtensionOnDisconnectCallback() {
    this.#extensionCallbacks.onDisconnect = null;
  }

  #executeWhenOuinetExits_ = [];
  #executeWhenOuinetExits(lambda) {
    if(
      this.#ouinetStage === OuinetStages.Init ||
      this.#ouinetStage === OuinetStages.Exited ||
      this.#ouinetStage === OuinetStages.Error
    ) {
      lambda();
    } else {
      this.#executeWhenOuinetExits_.push(lambda);
    }
  }
  #executeAfterOuinetExits_ = [];
  #executeAfterOuinetExits(lambda) {
    if(
      this.#ouinetStage === OuinetStages.Init ||
      this.#ouinetStage === OuinetStages.Exited ||
      this.#ouinetStage === OuinetStages.Error
    ) {
      lambda();
    } else {
      this.#executeAfterOuinetExits_.push(lambda);
    }
  }

  #onOuinetExit(connectionId, _exitCode) {
    for (const lambda of this.#executeWhenOuinetExits_) {
      try {
        lambda();
      } catch (e) {
        lazy.logger.error(e);
      }
    }
    this.#executeWhenOuinetExits_ = [];

    if (connectionId !== this.#connectionId) {
      lazy.logger.debug("Abandoning cancelled connection attempt");
      this.#executeAfterOuinetExits_ = [];
      return;
    }

    this.#unloadOuinetCertificate();

    this.#ouinetProcess = null;
    this.#metricsRecordId = undefined;

    if (
      this.#ouinetStage === OuinetStages.StartingProcess ||
      this.#ouinetStage === OuinetStages.ConnectingToNetwork
    ) {
        if (Services.prefs.getStringPref(OuinetPrefs.logging_level) === "disabled") {
          this.#ouinetState.errors.failed_to_start_suggest_logging = true;
        } else {
          if (lazy.OuinetLauncherUtil.getOuinetFile("logfile", false).exists())
            this.#ouinetState.errors.failed_to_start_show_log = true;
          else
            this.#ouinetState.errors.failed_to_start = true;
        }
        this.#setOuinetStage(OuinetStages.Error, false);
    }
    if (this.#ouinetStage === OuinetStages.Restarting) {
      this.#ouinetStage = OuinetStages.Exited;
      this.connect();
    }
    else if (
      this.#ouinetStage !== OuinetStages.Exited &&
      this.#ouinetStage !== OuinetStages.Restarting &&
      this.#ouinetStage !== OuinetStages.Error
    ) {
      this.#setOuinetStage(OuinetStages.Init, false);
    }

    if (this.#ouinetStage !== OuinetStages.Error) {
      this.#initOuinetState();
    }

    for (const lambda of this.#executeAfterOuinetExits_) {
      try {
        lambda();
      } catch (e) {
        lazy.logger.error(e);
      }
    }
    this.#executeAfterOuinetExits_ = [];

    this.#sendNotifications();
  }

  async connect() {
    lazy.logger.debug("CenoNetwork.connect()");
    if (
      this.#ouinetStage !== OuinetStages.Init &&
      this.#ouinetStage !== OuinetStages.Exited &&
      this.#ouinetStage !== OuinetStages.Restarting &&
      this.#ouinetStage !== OuinetStages.Error
    ) {
      lazy.logger.warn("Ignoring double connect request", this.#ouinetStage);
      return;
    }

    this.#directNavigationPending = false;
    this.#initOuinetState();
    this.#setOuinetStage(OuinetStages.StartingProcess, true);
    // Current connection can be stopped and restarted during await in the middle of this async function,
    // Not enough to evaluate #ouinetStage alone.
    // need to know if we are still in the same connection.
    const connectionId = Number(++this.#connectionId);

    this.#credentials.proxy_password = randomString(16);
    this.#credentials.frontend_password = randomString(16);
    this.#credentials.basic_auth = 'Basic ' + btoa(
      this.#credentials.frontend_user + ':' +
      this.#credentials.frontend_password);

    this.#ouinetProcess = new lazy.OuinetProcess((exitCode) => { this.#onOuinetExit(connectionId, exitCode); });

    await this.#ouinetProcess.start(this.#credentials, this.#ouinetState);

    // Connection could be cancelled or restarted during the previous `await`.
    // Do the check after each await
    if (
      connectionId !== this.#connectionId ||
      this.#ouinetStage !== OuinetStages.StartingProcess
    ) {
      lazy.logger.debug("Abandoning cancelled connection attempt");
      return;
    }

    this.#setOuinetStage(OuinetStages.ConnectingToNetwork, true);

    const delayBetweenAttempts = 1000;
    while (
      connectionId === this.#connectionId &&
      this.#ouinetStage === OuinetStages.ConnectingToNetwork
    ) {
      if (await this.#connectToOuinet(connectionId, true)) {
        // noinspection ES6MissingAwait
        this.#pollApiStatus(connectionId);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, delayBetweenAttempts));
    }
  }

  cancel() {
    lazy.logger.debug("CenoNetwork.cancel() previous stage:", this.#ouinetStage);
    const connectionId = this.#connectionId;
    if (null !== this.#ouinetProcess) {
      this.#setOuinetStage(OuinetStages.Exiting);
      this.#ouinetProcess.stop();
      const doubleTapTimeout = 5000;
      new Promise(resolve => setTimeout(() => {
        if (
          connectionId === this.#connectionId &&
          this.#ouinetStage === OuinetStages.Exiting
        ){
          this.#ouinetProcess.stop();
        }
        resolve();
      }, doubleTapTimeout));
    } else {
      lazy.logger.warn("No connection to cancel");
    }
    this.#sendNotifications();
  }

  #restart(connectionId) {
    if (connectionId !== this.#connectionId) {
      return;
    }
    if (null !== this.#ouinetProcess) {
      this.#setOuinetStage(OuinetStages.Restarting);
      this.#ouinetProcess.stop();
      const doubleTapTimeout = 500;
      setTimeout(() => {
        if (
          connectionId === this.#connectionId &&
          this.#ouinetStage === OuinetStages.Restarting
        ){
          this.#ouinetProcess.stop();
        }
      }, doubleTapTimeout);
    } else {
      lazy.logger.warn("No connection to restart");
    }
    this.#sendNotifications();
  }

  async purgeOuinetCache() {
    lazy.logger.debug("Purging Ouinet cache");
    const { eQsatExtractor } = ChromeUtils.importESModule("resource:///modules/eQsatExtractor.sys.mjs");
    eQsatExtractor.cachePurge();

    await this.#waitForProcessToSettle();
    if (
      this.#ouinetStage === OuinetStages.Connected ||
      this.#ouinetStage === OuinetStages.Degraded
    ) {
      await this.#ouinetPostRequest({purge_cache: 'do'});
      this.#apiPollTimeoutResolver();
    }
  }

  async newIdentity() {
    await this.#waitForProcessToSettle();

    if (
      this.#ouinetStage === OuinetStages.Connected ||
      this.#ouinetStage === OuinetStages.Degraded
    ) {
      this.#extensionOnDisconnect();
      await this.#ouinetPostRequest({purge_cache: 'do'});
      this.#extensionOnConnect();
    } else {
      try {
        const bep5_http = lazy.OuinetLauncherUtil.getOuinetFile("bep5_http");
        if (bep5_http.exists()) {
          bep5_http.remove(true);
        }
      } catch (e) { lazy.logger.error("Failed to remove bep5_http dir:", e); }
      try {
        const logfile = lazy.OuinetLauncherUtil.getOuinetFile("logfile", false);
        if (logfile.exists()) {
          logfile.remove(false);
          this.#sendNotifications();
        }
      } catch (e) { lazy.logger.error("Failed to remove logfile:", e)}
    }
  }

  async observe(subject, topic, data) {
    if (topic === "nsPref:changed") {
      const fullPrefName = "ceno.network." + data;
      switch (fullPrefName) {
        case OuinetPrefs.origin_access:
        case OuinetPrefs.proxy_access:
        case OuinetPrefs.injector_access:
        case OuinetPrefs.distributed_cache:
          this.#setValueInAPI(data, Services.prefs.getBoolPref(fullPrefName) ? 'enable' : 'disable');
          this.#ouinetState.personal_unreachable = !Services.prefs.getBoolPref(OuinetPrefs.origin_access) && !Services.prefs.getBoolPref(OuinetPrefs.proxy_access);
          this.#ouinetState.public_unreachable = !Services.prefs.getBoolPref(OuinetPrefs.origin_access) && !Services.prefs.getBoolPref(OuinetPrefs.injector_access) && !Services.prefs.getBoolPref(OuinetPrefs.distributed_cache);
          this.#sendNotifications();
          break;

        case OuinetPrefs.logging_level:
          const logging_level = Services.prefs.getStringPref(OuinetPrefs.logging_level);
          if (logging_level === "disabled") {
            const removeLogfile = () => {
              if (Services.prefs.getStringPref(OuinetPrefs.logging_level) === "disabled") {
                try {
                  const logfile = lazy.OuinetLauncherUtil.getOuinetFile("logfile", false);
                  if (logfile.exists()) {
                    logfile.remove(false);
                    this.#sendNotifications();
                  }
                } catch (e) {
                  lazy.logger.error("Failed to remove log file: ", e);
                }
              }
            };
            this.#executeWhenOuinetExits(removeLogfile);
            await this.#setValueInAPI("logfile", "disable");
          } else if (!["silly", "debug", "verbose", "info", "warn", "error", "abort", "disabled"].includes(logging_level)) {
            Services.prefs.setStringPref(OuinetPrefs.logging_level, "disabled");
          } else {
            this.#restartIfRunning();
          }
          break;

        case OuinetPrefs.udp_mux_port:
        case OuinetPrefs.udp_mux_port_random: {
          const removeLastUsedPort = () => {
            try {
              const lastUsedPort = lazy.OuinetLauncherUtil.getOuinetFile("last_used_udp_port", false);
              if (lastUsedPort.exists()) {
                lastUsedPort.remove(false);
              }
            } catch (e) {
              lazy.logger.error("Failed to remove last_used_udp_port file: ", e);
            }
          };
          this.#executeWhenOuinetExits(removeLastUsedPort);
          break;
        }
      }

      const restartablePrefs = [
        OuinetPrefs.doh,
        OuinetPrefs.bridge,
        OuinetPrefs.udp_mux_port,
        OuinetPrefs.udp_mux_port_random,
      ];
      if (restartablePrefs.includes(fullPrefName)) {
        this.#restartIfRunning();
      }
    } else if (topic === "firewall-modified") {
      lazy.logger.debug(`Firewall status: ${data}`);
      // List of firewall status strings defined in toolkit\components\ouinet-native-helpers\Firewall.cpp
      switch (data) {
        case "Blocked":
        case "BlockedByDefault":
          this.#ouinetState.blocked_by_firewall = true;
          if (this.#ouinetState.connection_was_made) {
            this.#ouinetState.errors.firewall = true;
          }
          break;

        // case "Allowed":
        // case "AllowedByDefault":
        // case "FirewallDisabled":
        default:
          this.#ouinetState.blocked_by_firewall = false;
          this.#ouinetState.errors.firewall = false;
          break;
      }
      this.#sendNotifications();
    } else if (topic === "network-status-changed") {
      lazy.logger.debug(`Network status: ${data}`);
      const newStatus = data === "Online" ? InternetStatus.Online : InternetStatus.Offline;
      if (this.#internetStatus === newStatus) {
        return;
      }
      this.#internetStatus = newStatus;
      this.#sendNotifications();
    } else {
      lazy.logger.error("Unknown message: ", subject, topic, data);
    }
  }

  showLogFile() {
    Services.wm.getMostRecentWindow("navigator:browser").gBrowser.addTab(
      "file://" + lazy.OuinetLauncherUtil.getOuinetFile("logfile", false).path,
      {
        inBackground: false,
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      }
    );
  }

  enableLoggingAndConnect() {
    Services.prefs.setStringPref(OuinetPrefs.logging_level, "info");
    return CenoNetwork.connect();
  }

  allowFirewall() {
    const portToAllow = this.#ouinetState.udp_mux_port_random ? 0 : this.#ouinetState.udp_mux_port_actual;
    lazy.logger.debug('Attempting to add firewall rule for UDP port', portToAllow);
    const options = {
      command: lazy.OuinetLauncherUtil.getOuinetFile("client-firewall-allow", false).path,
      arguments: [String(portToAllow)],
      stdin: 'devnull',
      stdout: 'devnull',
      stderr: 'devnull',
      workdir: lazy.OuinetLauncherUtil.getOuinetFile("startup-dir", false).path,
    };
    lazy.Subprocess.call(options)
      .then(subprocess => subprocess.wait())
      .then(({ exitCode }) => {
        if (exitCode !== 0) {
          throw new Error(`exit code ${exitCode}`);
        }
        lazy.logger.debug('Firewall rules added successfully');
      }).catch (error => {
        lazy.logger.error("Failed to add firewall rules:", error);
      })
  }

  async #loadOuinetCredentials() {
    const proxyGuid = getOrCreateGuid(Secrets.proxy_guid_pref);
    const frontendGuid = getOrCreateGuid(Secrets.frontend_guid_pref);
    const [proxyLogins, frontendLogins] = await Promise.all([
      Services.logins.searchLoginsAsync({guid: proxyGuid}),
      Services.logins.searchLoginsAsync({guid: frontendGuid}),
    ]);
    const proxyLogin = proxyLogins[0];
    const frontendLogin = frontendLogins[0];
    this.#credentials.proxy_password = proxyLogin?.password ?? null;
    this.#credentials.frontend_password = frontendLogin?.password ?? null;
    this.#credentials.basic_auth = null;
    if (!frontendLogin) {
      return;
    }
    this.#credentials.basic_auth = "Basic " + btoa(
      this.#credentials.frontend_user + ":" + this.#credentials.frontend_password
    );
  }

  async #storeSecret(username, password, realm, guid, origin, connectionId) {
    const logins = await Services.logins.searchLoginsAsync({guid});
    if (connectionId !== this.#connectionId) {
      return null;
    }

    const existing = logins[0];
    if (existing) {
      if (existing.httpRealm !== realm || existing.username !== username) {
        throw new Error(`Unexpected login stored under GUID ${guid}`);
      }
      const updatedLogin = existing.clone();
      updatedLogin.origin = origin;
      updatedLogin.password = password;
      await Services.logins.modifyLoginAsync(existing, updatedLogin);
      return;
    }

    const newLogin = new Components.Constructor(
      "@mozilla.org/login-manager/loginInfo;1",
      Ci.nsILoginInfo,
      "init"
    )(origin, null, realm, username, password, "", "");
    newLogin.QueryInterface(Ci.nsILoginMetaInfo);
    newLogin.guid = guid;
    await Services.logins.addLoginAsync(newLogin);
  }
}

export const CenoNetwork = new _CenoNetwork();
