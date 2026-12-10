import type { CompanyLimits } from '../shared/companies.js';

export function CompanyUsage({
  companies,
  brands,
  limits,
}: {
  companies: number;
  brands: number;
  limits: CompanyLimits;
}) {
  const exceeded = companies > (limits.companies ?? Infinity) || brands > (limits.brands ?? Infinity);

  return (
    <>
      <dl className="intake-metrics" aria-label="Company and brand usage">
        <dt>Companies</dt>
        <dd>
          {companies}{limits.companies !== null && ' of ' + limits.companies}
        </dd>

        <dt>Brands</dt>
        <dd>
          {brands}{limits.brands !== null && ' of ' + limits.brands}
        </dd>
      </dl>

      {exceeded ? (
        <p role="status">
          Your plan limit has been exceeded. Your existing companies and brands stay available.
        </p>
      ) : null}
    </>
  );
}
