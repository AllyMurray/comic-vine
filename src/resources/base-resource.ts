import { ResourceType } from './resource-type.js';
import { ComicVineGenericRequestError } from '../errors/index.js';
import type {
  RetrieveOptions,
  ListOptions,
  HttpClient,
  UrlBuilder,
  PickFilters,
} from '../types/index.js';
import type { Response } from '../types/response.js';

// Common interface that all resources must implement
export interface ResourceInterface {
  retrieve(id: number, options?: Record<string, unknown>): Promise<unknown>;
  list(
    options?: Record<string, unknown>,
  ): Promise<unknown> & AsyncIterable<unknown>;
}

export abstract class BaseResource<
  Resource,
  ResourceListItem,
> implements ResourceInterface {
  protected abstract resourceType: ResourceType;

  constructor(
    private httpClient: HttpClient,
    private urlBuilder: UrlBuilder,
  ) {}

  async retrieve<FieldKey extends keyof Resource>(
    id: number,
    options?: RetrieveOptions<FieldKey>,
  ) {
    type ReturnType<T> = T extends object ? Pick<Resource, FieldKey> : Resource;

    const url = this.urlBuilder.retrieve(this.resourceType, id, options);
    const _fieldList = options?.fieldList;
    type ResponseType = ReturnType<typeof _fieldList>;
    const response = await this.httpClient.get<Response<ResponseType>>(url, {
      priority: options?.priority,
    });

    return response.results;
  }

  private async fetchPage<FieldKey extends keyof ResourceListItem>(
    options?: ListOptions<FieldKey, PickFilters<ResourceListItem>>,
  ) {
    type ReturnType<T> = T extends object
      ? Pick<ResourceListItem, FieldKey>
      : ResourceListItem;

    const url = this.urlBuilder.list(this.resourceType, options);
    const _fieldList = options?.fieldList;
    type ResponseType = ReturnType<typeof _fieldList>;
    const response = await this.httpClient.get<Response<Array<ResponseType>>>(
      url,
      {
        priority: options?.priority,
      },
    );

    return {
      limit: response.limit,
      numberOfPageResults: response.numberOfPageResults,
      numberOfTotalResults: response.numberOfTotalResults,
      offset: response.offset,
      data: response.results,
    };
  }

  list<FieldKey extends keyof ResourceListItem>(
    options?: ListOptions<FieldKey, PickFilters<ResourceListItem>>,
  ) {
    // Read each option once, including values supplied by prototype getters.
    const { fieldList, filter, sort } = options ?? {};
    const query = options && {
      limit: options.limit,
      offset: options.offset,
      priority: options.priority,
      fieldList: fieldList?.slice(),
      filter: filter && { ...filter },
      sort: sort && { field: sort.field, direction: sort.direction },
    };

    // Proxy the call to this.fetchPage so that we can close over `this`, allowing access in the iterator
    const fetchPage = (opts?: Parameters<typeof this.fetchPage>[0]) =>
      this.fetchPage.call(this, opts);
    const fetchPagePromise = fetchPage(query);

    const asyncIterator = {
      async *[Symbol.asyncIterator]() {
        const defaultPageSize = 100;
        const limit = query?.limit ?? defaultPageSize;
        let response = await fetchPagePromise;

        while (true) {
          for (const resource of response.data) {
            yield resource;
          }

          const offset = response.offset + response.numberOfPageResults;
          if (
            !response.numberOfPageResults ||
            offset >= response.numberOfTotalResults
          ) {
            break;
          }

          response = await fetchPage({ ...query, limit, offset });
          if (response.offset < offset) {
            if (response.data.length === 0) break;
            throw new ComicVineGenericRequestError(
              `Requested offset ${offset}, received ${response.offset}`,
            );
          }
        }
      },
    };

    const promiseWithAsyncIterator = Object.assign(
      fetchPagePromise,
      asyncIterator,
    );

    return promiseWithAsyncIterator;
  }
}
