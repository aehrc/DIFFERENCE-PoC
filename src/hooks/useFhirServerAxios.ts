/*
 * Copyright 2025 Commonwealth Scientific and Industrial Research
 * Organisation (CSIRO) ABN 41 687 119 230.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import axios from "axios";
import { jwtDecode, JwtPayload } from "jwt-decode";
import { useContext } from "react";
import { FhirServerContext } from "@/contexts/FhirServerContext.tsx";
import { responseIsTokenResponse, TokenResponse } from "@/utils/oauth.ts";
import useSourceFhirServer from "./useSourceFhirServer";
import useConfig from "@/hooks/useConfig.ts";

// Refresh at most this long before expiry. For short-lived tokens the margin
// is capped at half the token's lifetime, otherwise a token that lives for
// less than this margin (e.g. Keycloak's default of 5 minutes) would be
// refreshed before every single request.
const MAX_REFRESH_MARGIN_MS = 10 * 60 * 1000;

// Concurrent requests that all find the token due for refresh share a single
// refresh call rather than each spending the same refresh token.
const inFlightRefreshes = new Map<string, Promise<TokenResponse | null>>();

function isDueForRefresh(token: JwtPayload): boolean {
  if (!token.exp) return false;
  const expiresAtMs = token.exp * 1000;
  const lifetimeMs =
    token.iat !== undefined
      ? (token.exp - token.iat) * 1000
      : MAX_REFRESH_MARGIN_MS * 2;
  const marginMs = Math.min(MAX_REFRESH_MARGIN_MS, lifetimeMs / 2);
  return expiresAtMs - marginMs < Date.now();
}

function isExpired(token: JwtPayload): boolean {
  return token.exp !== undefined && token.exp * 1000 <= Date.now();
}

async function discoverTokenEndpoint(serverUrl: string): Promise<string> {
  try {
    const response = await fetch(
      `${serverUrl.replace(/\/$/, "")}/.well-known/smart-configuration`,
      { headers: { Accept: "application/json" } }
    );
    if (!response.ok) return "";
    const body = await response.json();
    return typeof body.token_endpoint === "string" ? body.token_endpoint : "";
  } catch {
    return "";
  }
}

async function refreshAccessToken(
  tokenEndpoint: string,
  refreshToken: string,
  clientId: string,
  previousTokenResponse: TokenResponse | null
): Promise<TokenResponse | null> {
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `HTTP error when performing ${tokenEndpoint}. Status: ${response.status}`
    );
  }

  // A refresh response may omit fields the original response carried (e.g.
  // id_token, or refresh_token when it isn't rotated), so keep those.
  const resBody = { ...previousTokenResponse, ...(await response.json()) };
  if (responseIsTokenResponse(resBody)) {
    return resBody;
  }

  return null;
}

function refreshAccessTokenOnce(
  tokenEndpoint: string,
  refreshToken: string,
  clientId: string,
  previousTokenResponse: TokenResponse | null
): Promise<TokenResponse | null> {
  const key = `${tokenEndpoint}|${refreshToken}`;
  let refresh = inFlightRefreshes.get(key);
  if (!refresh) {
    refresh = refreshAccessToken(
      tokenEndpoint,
      refreshToken,
      clientId,
      previousTokenResponse
    ).finally(() => inFlightRefreshes.delete(key));
    inFlightRefreshes.set(key, refresh);
  }
  return refresh;
}

function useAxios(serverUrl = "") {
  const { serverUrl: sourceServerUrl } = useSourceFhirServer();
  serverUrl = serverUrl || sourceServerUrl;

  const config = useConfig();

  const { oAuthClientId } =
    config.secondaryFhirServer &&
    serverUrl === config.secondaryFhirServer.fhirServerUrl
      ? config.secondaryFhirServer
      : config;
  const fhirServerContext = useContext(FhirServerContext)[serverUrl];
  if (!fhirServerContext) return null;
  const {
    authRequired,
    tokenEndpoint,
    tokenResponse,
    accessToken,
    refreshToken,
    setTokenEndpoint,
    setTokenResponse,
  } = fhirServerContext;

  if (authRequired && !accessToken) return null;

  const axiosInstance = axios.create({
    baseURL: serverUrl,
  });

  axiosInstance.interceptors.request.use(
    async (config) => {
      if (accessToken) {
        let tokenToSend = accessToken;
        const decodedToken = jwtDecode(accessToken);

        if (refreshToken && isDueForRefresh(decodedToken)) {
          try {
            // The endpoint can be missing if it wasn't persisted (e.g. a
            // session that predates it being stored); rediscover it rather
            // than POSTing to an empty URL, which resolves to the current page.
            let endpoint = tokenEndpoint;
            if (!endpoint) {
              endpoint = await discoverTokenEndpoint(serverUrl);
              if (endpoint) setTokenEndpoint(endpoint);
            }

            if (endpoint) {
              const newTokenResponse = await refreshAccessTokenOnce(
                endpoint,
                refreshToken,
                oAuthClientId ?? "",
                tokenResponse
              );
              if (newTokenResponse) {
                setTokenResponse(newTokenResponse);
                tokenToSend = newTokenResponse.access_token;
              }
            } else {
              console.warn(
                `No token endpoint found for ${serverUrl}; not refreshing token`
              );
            }
          } catch (error) {
            console.error("Failed to refresh token", error);
            // Only drop the session once the current token can no longer be
            // used; until then, keep sending it.
            if (isExpired(decodedToken)) {
              setTokenResponse(null);
            }
          }
        }

        config.headers.Authorization = `Bearer ${tokenToSend}`;
      }

      // Reuse existing config if not token (should not happen)
      return config;
    },
    (error) => Promise.reject(error)
  );

  return axiosInstance;
}

export default useAxios;
