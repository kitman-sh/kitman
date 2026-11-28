type ApiUrlConfig = {
  readonly kitmanApiServerUrl?: string
  readonly kitmanApiProxyTarget?: string
  readonly public: { readonly kitmanApiBaseUrl: string }
}

/**
 * The API address server rendering calls: the in-cluster Service when configured, else the dev proxy target, else the
 * public URL, which from inside the cluster goes out through the ingress and back.
 */
export function serverApiBaseUrl(config: ApiUrlConfig): string {
  return config.kitmanApiServerUrl || config.kitmanApiProxyTarget || config.public.kitmanApiBaseUrl
}
