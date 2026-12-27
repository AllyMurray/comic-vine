import { JSDOM } from 'jsdom';
import pluralize from 'pluralize';
import { camelCase, snakeCase } from 'change-case';
import type { CodeComment, InferredTypeGraph } from './types.js';

/** The Comic Vine API calls the "Thing" resource "object"; remap for the SDK. */
const mapApiNameToSdkName = (input: string): string => {
  return input.replace('object', 'thing');
};

/**
 * Parse the Comic Vine API documentation HTML and extract property descriptions
 * for each resource type.
 */
export function extractCommentsFromHtml(htmlContent: string): CodeComment[] {
  const { document } = new JSDOM(htmlContent).window;

  return Array.from(
    document.querySelectorAll('h3 + table > tbody'),
    (table) => {
      let title = '';
      const fields: CodeComment['fields'] = [];
      let currentSection = '';

      for (const [i, row] of Array.from(table.children).entries()) {
        if (i === 0) {
          const rawTitle = mapApiNameToSdkName(
            camelCase(row.textContent.replace('URL: /', '')),
          );
          title = pluralize.isSingular(rawTitle)
            ? `${rawTitle}Details`
            : `${pluralize.singular(rawTitle)}ListItem`;
          continue;
        }

        // Detail tables use one cell for section headings and lists use three.
        const cells = row.children;
        if (cells.length === 1 || cells.length === 3) {
          currentSection = camelCase(cells[0]!.textContent);
          continue;
        }
        if (currentSection !== 'fields') continue;

        const propertyName = (row.firstElementChild?.textContent ?? '').replace(
          '_credit',
          '',
        );
        const comment = Array.from(
          row.querySelectorAll(':nth-child(2)'),
          (element) => element.textContent,
        ).join('');
        fields.push({ propertyName, comment: mapApiNameToSdkName(comment) });
      }

      return { title, fields };
    },
  );
}

/**
 * Apply property descriptions from comments to an InferredTypeGraph.
 * Sets the `description` field on matching PropertyInfo entries.
 */
export function applyComments(
  graph: InferredTypeGraph,
  comments: CodeComment[],
): void {
  // Match the root type against comments
  const rootComments = comments.find(
    (x) => x.title === camelCase(graph.rootType.name),
  );
  if (rootComments) {
    for (const prop of graph.rootType.properties) {
      // The HTML docs use e.g. "issue_credits" which is stored as "issues"
      // after _credit stripping. Apply the same normalisation to
      // the API property name so they match.
      const normalised = snakeCase(prop.name).replace('_credit', '');
      const found = rootComments.fields?.find(
        (x) => x.propertyName === normalised,
      );
      if (found) {
        prop.description = found.comment;
      }
    }
  }
}
