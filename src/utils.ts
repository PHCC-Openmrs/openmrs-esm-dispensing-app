import template from 'lodash/template';
import { type useSWRConfig } from 'swr';
import {
  type Coding,
  type DispensingStore,
  type DosageInstruction,
  type Medication,
  type MedicationDispense,
  MedicationDispenseStatus,
  type MedicationReferenceOrCodeableConcept,
  type MedicationRequest,
  type MedicationRequestBundle,
  MedicationRequestFulfillerStatus,
  MedicationRequestStatus,
  type Quantity,
} from './types';
import { createGlobalStore, fhirBaseUrl, parseDate, restBaseUrl, useStore } from '@openmrs/esm-framework';
import {
  OPENMRS_FHIR_EXT_DISPENSE_RECORDED,
  OPENMRS_FHIR_EXT_MEDICINE,
  OPENMRS_FHIR_EXT_REQUEST_FULFILLER_STATUS,
  PRESCRIPTION_DETAILS_ENDPOINT,
  PRESCRIPTIONS_TABLE_ENDPOINT,
} from './constants';

type ScopedMutator = ReturnType<typeof useSWRConfig>['mutate'];

const unitsDontMatchErrorMessage =
  "Misconfiguration, please contact your System Administrator:  Can't calculate quantity dispensed if units don't match. Likely issue: allowModifyingPrescription and restrictTotalQuantityDispensed configuration parameters both set to true. " +
  'Either set restrictTotalQuantityDispensed to false or set allowModifyingPrescription to false. If you have previously entered dispense events that modified prescriptions, you will likely need to clean up or remove that data before setting restrictTotalQuantityDispensed to true.';

/**
 * Computes the fulfiller status for a bundle
 *
 * @param medicationRequestBundle
 * @param restrictTotalQuantityDispensed
 * @param isDeleteOfCompletedDispense was this a delete event of a completed dispense?
 */
export function computeFulfillerStatus(
  medicationRequestBundle: MedicationRequestBundle,
  restrictTotalQuantityDispensed: boolean,
  isDeleteOfCompletedDispense: boolean = false,
): MedicationRequestFulfillerStatus {
  if (restrictTotalQuantityDispensed && computeQuantityRemaining(medicationRequestBundle) <= 0) {
    // if we set to restrict total quantity dispenses and quantity remaining less than 0, set status to completed
    return MedicationRequestFulfillerStatus.completed;
  }

  // otherwise, set based on most recent dispense status as follows
  const mostRecentMedicationDispenseStatus = getMostRecentMedicationDispenseStatus(medicationRequestBundle.dispenses);

  // if the most recent dispense was declined, set the fulfiller status to declined
  if (mostRecentMedicationDispenseStatus === MedicationDispenseStatus.declined) {
    return MedicationRequestFulfillerStatus.declined;
  }

  // if the most recent dispense was on hold, set the fulfiller status to on hold
  if (mostRecentMedicationDispenseStatus === MedicationDispenseStatus.on_hold) {
    return MedicationRequestFulfillerStatus.on_hold;
  }

  // a little more complicated logic for the "completed" status:
  // if we are in 'restrictTotalQuantityDispense' mode, skip, just clear out the "completed" since our calculation above did not flag it as completed
  // otherwise, if the most recent dispense was completed, set the fulfiller status to completed *if* the current request status is completed *and* this is not a delete of completed dispense
  // the idea here is that entering/editing a dispense event without providing further info should not change the status of the overall order, but a delete of completed dispense should always remove any completed status on the overall order
  if (!restrictTotalQuantityDispensed && mostRecentMedicationDispenseStatus === MedicationDispenseStatus.completed) {
    return medicationRequestBundle.request.status === MedicationRequestStatus.completed && !isDeleteOfCompletedDispense
      ? MedicationRequestFulfillerStatus.completed
      : null;
  }

  return null;
}
/**
 * Captures the logic to compute the new fulfiller status after a dispense event, where dispense event = a medication dispense where medication is actually dispensed (as opposed one with status "on_hold" or "declined")
 *
 * @param medicationDispense the medication dispense being added or editing
 * @param medicationRequestBundle the entire existing bundle associated with the dispense being added/edited
 * @param restrictTotalQuantityDispensed value of the "dispenseBehavior.restrictTotalQuantityDispensed"
 */
export function computeNewFulfillerStatusAfterDispenseEvent(
  medicationDispense: MedicationDispense,
  medicationRequestBundle: MedicationRequestBundle,
  restrictTotalQuantityDispensed: boolean,
) {
  // add or edit the existing bundle as necessary
  let dispenses = [...medicationRequestBundle.dispenses];

  if (!medicationDispense.id) {
    // new dispense, add to the array
    dispenses = [medicationDispense, ...dispenses];
  } else {
    // edited dispense, swap out
    dispenses = dispenses.map((dispense) => (dispense.id === medicationDispense.id ? medicationDispense : dispense));
  }

  // then call computeFulfillerStatus to compute status
  return computeFulfillerStatus(
    {
      request: medicationRequestBundle.request,
      dispenses: dispenses,
    },
    restrictTotalQuantityDispensed,
    false,
  );
}

/**
 * Captures the logic to compute the new fulfiller status after a medication dispense is deleted
 *
 * @param deletedMedicationDispense the medication dispense we are deleting delete
 * @param medicationRequestBundle the entire existing bundle associated with the dispense being delete
 * @param restrictTotalQuantityDispensed value of the "dispenseBehavior.restrictTotalQuantityDispensed"
 */
export function computeNewFulfillerStatusAfterDelete(
  deletedMedicationDispense: MedicationDispense,
  medicationRequestBundle: MedicationRequestBundle,
  restrictTotalQuantityDispensed: boolean,
): MedicationRequestFulfillerStatus {
  // filter out the dispense being deleted and call computeFulfillerStatus
  return computeFulfillerStatus(
    {
      request: medicationRequestBundle.request,
      dispenses: medicationRequestBundle.dispenses.filter((dispense) => dispense.id !== deletedMedicationDispense.id),
    },
    restrictTotalQuantityDispensed,
    deletedMedicationDispense.status === MedicationDispenseStatus.completed,
  );
}

export function computeQuantityRemaining(medicationRequestBundle: MedicationRequestBundle): number {
  if (medicationRequestBundle) {
    // hard protect against quantity type mistmatch
    if (!getQuantityUnitsMatch([medicationRequestBundle.request, ...medicationRequestBundle.dispenses])) {
      throw new Error(unitsDontMatchErrorMessage);
    }

    return (
      computeTotalQuantityOrdered(medicationRequestBundle.request) -
      computeTotalQuantityDispensed(medicationRequestBundle.dispenses)
    );
  }
  return 0;
}

/** Dispensed and ordered quantities are decimals, so compare them with a little slack, as the server does. */
const QUANTITY_TOLERANCE = 0.0001;

/**
 * Whether a dispense of `quantity` uses up everything left on the prescription, which is the only
 * time extra can be given on top of it. Always false when the remaining quantity isn't tracked
 * (restrictTotalQuantityDispensed off), since there is then nothing to be extra to.
 */
export function canAddExtraQuantity(quantity: number, quantityRemaining: number): boolean {
  return (
    quantityRemaining != null &&
    quantityRemaining > QUANTITY_TOLERANCE &&
    Math.abs((quantity ?? 0) - quantityRemaining) <= QUANTITY_TOLERANCE
  );
}

/** Whether `quantity` is more than is left to dispense; never when the remaining quantity isn't tracked. */
export function exceedsQuantityRemaining(quantity: number, quantityRemaining: number): boolean {
  return quantityRemaining != null && (quantity ?? 0) > Math.max(0, quantityRemaining) + QUANTITY_TOLERANCE;
}

/**
 * How much of a completed dispense was given beyond the prescription. Not stored anywhere: the
 * completed dispenses are added up in the order they were handed over, and whatever a dispense
 * takes past the ordered total is its extra. Extra is only ever added to the dispense that uses
 * up what is left, so this is that dispense's extra, and 0 for every other one.
 */
export function computeExtraQuantity(
  medicationRequestBundle: MedicationRequestBundle,
  medicationDispense: MedicationDispense,
): number {
  const totalOrdered = medicationRequestBundle?.request
    ? computeTotalQuantityOrdered(medicationRequestBundle.request)
    : null;
  if (
    !totalOrdered ||
    medicationDispense?.status !== MedicationDispenseStatus.completed ||
    !getQuantityUnitsMatch([medicationRequestBundle.request, ...medicationRequestBundle.dispenses])
  ) {
    return 0;
  }
  const inHandOverOrder = medicationRequestBundle.dispenses
    .filter((dispense) => dispense.status === MedicationDispenseStatus.completed)
    .sort(sortMedicationDispensesByWhenHandedOver)
    .reverse();
  let dispensedBefore = 0;
  for (const dispense of inHandOverOrder) {
    const dispensedAfter = dispensedBefore + (dispense.quantity?.value ?? 0);
    if (dispense.id === medicationDispense.id) {
      const extra = dispensedAfter - Math.max(totalOrdered, dispensedBefore);
      return extra > QUANTITY_TOLERANCE ? extra : 0;
    }
    dispensedBefore = dispensedAfter;
  }
  return 0;
}

/**
 * Given a set of medication dispenses, calculate the total quantity dispensed
 * @param medicationDispenses
 */
export function computeTotalQuantityDispensed(medicationDispenses: Array<MedicationDispense>): number {
  if (medicationDispenses) {
    if (!getQuantityUnitsMatch(medicationDispenses)) {
      throw new Error(unitsDontMatchErrorMessage);
    }
    const quantity = medicationDispenses
      .map((medicationDispense) => (medicationDispense.quantity?.value ? medicationDispense.quantity?.value : 0))
      .reduce((acc, currentValue) => acc + currentValue, 0);
    return quantity;
  } else {
    return 0;
  }
}

/**
 * Given a medication request, calculate the total quantity ordered (including all refills)
 * @param medicationRequest
 */
export function computeTotalQuantityOrdered(medicationRequest: MedicationRequest): number {
  const refillsAllowed = getRefillsAllowed(medicationRequest);
  if (medicationRequest.dispenseRequest?.quantity?.value) {
    return medicationRequest.dispenseRequest.quantity.value * (1 + (refillsAllowed ? refillsAllowed : 0));
  } else {
    return null;
  }
}

/**
 * How many fills the prescriber authorized: the original fill plus one per refill.
 *
 * Note the off-by-one that trips people up - `numberOfRepeatsAllowed` counts the *repeats*,
 * so an order with 2 refills is three fills in total, which is why
 * `computeTotalQuantityOrdered` multiplies by `1 + refills`.
 */
export function computeTotalFills(medicationRequest: MedicationRequest): number {
  const refillsAllowed = getRefillsAllowed(medicationRequest);
  return 1 + (refillsAllowed ? refillsAllowed : 0);
}

/**
 * How many fills are still owed on this request, the original fill included.
 *
 * Derived from quantity rather than from a count of dispense records, because a pharmacist
 * can hand over less than a full fill; a fill is only used up once its whole quantity is out.
 * Returns null when the order carries no per-fill quantity, since there is then nothing to
 * divide by and no meaningful fill count.
 *
 * Throws the units-mismatch error via `computeQuantityRemaining`, so callers must check
 * `getQuantityUnitsMatch` first, exactly as they already do for the dispensed total.
 */
export function computeFillsRemaining(medicationRequestBundle: MedicationRequestBundle): number {
  const perFillQuantity = medicationRequestBundle?.request?.dispenseRequest?.quantity?.value;
  if (!perFillQuantity) {
    return null;
  }
  return Math.max(0, Math.ceil(computeQuantityRemaining(medicationRequestBundle) / perFillQuantity));
}

/**
 * Given a medication request and an array of medication dispenses, fetch all dispenses authorized by that request
 *
 * @param medicationRequest
 * @param medicationDispenses
 */
export function getAssociatedMedicationDispenses(
  medicationRequest: MedicationRequest,
  medicationDispenses: Array<MedicationDispense>,
): Array<MedicationDispense> {
  return medicationDispenses?.filter((medicationDispense) =>
    medicationDispense?.authorizingPrescription?.some((prescription) =>
      prescription.reference.endsWith(medicationRequest.id),
    ),
  );
}

/**
 * Given a medication dispense and an array of medication requests, fetch request which authorized this request
 *
 * @param medicationDispense
 * @param medicationRequests
 */
export function getAssociatedMedicationRequest(
  medicationDispense: MedicationDispense,
  medicationRequests: Array<MedicationRequest>,
): MedicationRequest {
  return medicationRequests.find((medicationRequest) =>
    medicationDispense?.authorizingPrescription?.some((prescription) =>
      prescription.reference.endsWith(medicationRequest.id),
    ),
  );
}

/**
 * Given an array of CodeableConcept codings, return the first one without an associated system (which should be the concept-referenced-by-uuid coding)
 * @param codings
 */
export function getConceptCoding(codings: Coding[]): Coding {
  return codings ? codings.find((c) => !('system' in c) || c.system === undefined) : null;
}

/**
 * Given an array of CodeableConcept codings, return the display for the first one without an associated system (which should be the concept-referenced-by-uuid coding)
 * @param codings
 */
export function getConceptCodingDisplay(codings: Coding[]): string {
  return getConceptCoding(codings)?.display;
}

/**
 * Given an array of CodeableConcept codings, return the code for the first one without an associated system (which should be the concept-referenced-by-uuid coding)
 * @param codings
 */
export function getConceptCodingUuid(codings: Coding[]): string {
  return getConceptCoding(codings)?.code;
}

/**
 * Fetch the "recorded" extension off a medication request
 * @param medicationDispense
 */
export function getDateRecorded(medicationDispense: MedicationDispense): string {
  return medicationDispense?.extension?.find((ext) => ext.url === OPENMRS_FHIR_EXT_DISPENSE_RECORDED)?.valueDateTime;
}

export function getDosageInstruction(dosageInstructions: Array<DosageInstruction>): DosageInstruction {
  if (dosageInstructions?.length > 0) {
    return dosageInstructions[0];
  }
  return null;
}

/**
 * Fetch the "fulfiller status" extension off a medication request
 * @param medicationDispense
 */
export function getFulfillerStatus(medicationRequest: MedicationRequest): MedicationRequestFulfillerStatus {
  return medicationRequest?.extension?.find((ext) => ext.url === OPENMRS_FHIR_EXT_REQUEST_FULFILLER_STATUS)?.valueCode;
}

export function getMedicationsByConceptEndpoint(conceptUuid: string): string {
  return `${fhirBaseUrl}/Medication?code=${conceptUuid}`;
}

/**
 * Given a medication reference/codeable concept, format for display
 * When we have a medication reference (ie a coded Drug reference in the OpenMRS model) we simply use the display property associated with the medication reference
 * When we do not have medication reference, we display the associated concept and the OpenMRS DrugOrder.drugNonCoded string (which is stored in the codeable concept text field)
 *  (this may be slightly duplicative, but protects against the case when the provider only enters the formulation, not the drug, in the drugNonCoded field)
 * @param medication
 */
export function getMedicationDisplay(medication: MedicationReferenceOrCodeableConcept): string {
  return medication.medicationReference
    ? medication.medicationReference.display
    : getConceptCodingDisplay(medication?.medicationCodeableConcept.coding) +
        ': ' +
        medication?.medicationCodeableConcept.text;
}

// TODO does this need to null-check
export function getMedicationReferenceOrCodeableConcept(
  resource: MedicationRequest | MedicationDispense,
): MedicationReferenceOrCodeableConcept {
  return {
    medicationReference: resource.medicationReference,
    medicationCodeableConcept: resource.medicationCodeableConcept,
  };
}

/**
 * Given a set of medication requests, return the status of the one with the most recent recorded date
 */
export function getMostRecentMedicationDispenseStatus(
  medicationDispenses: Array<MedicationDispense>,
): MedicationDispenseStatus {
  const sorted = medicationDispenses?.sort(sortMedicationDispensesByWhenHandedOver);
  return sorted && sorted.length > 0 ? sorted[0].status : null;
}

/**
 * Given a set of medication requests, return the status of the one with the next most recent recorded date
 * (used when deleting the most recent, as we may need to update fulfiller status based on the next recent)
 */
export function getNextMostRecentMedicationDispenseStatus(
  medicationDispenses: Array<MedicationDispense>,
): MedicationDispenseStatus {
  const sorted = medicationDispenses?.sort(sortMedicationDispensesByWhenHandedOver);
  return sorted && sorted.length > 1 ? sorted[1].status : null;
}

export function getMedicationRequestBundleContainingMedicationDispense(
  medicationRequestBundles: Array<MedicationRequestBundle>,
  medicationDispense: MedicationDispense,
) {
  return medicationRequestBundles.find((bundle) =>
    bundle.dispenses.find((dispense) => dispense.id === medicationDispense.id),
  );
}

/**
 * Given a FHIR Medication, returns the string value stored in the "http://fhir.openmrs.org/ext/medicine#drugName" extension
 * @param medication
 */
export function getOpenMRSMedicineDrugName(medication: Medication): string {
  if (!medication || !medication.extension) {
    return null;
  }

  const medicineExtension = medication.extension.find((ext) => ext.url === OPENMRS_FHIR_EXT_MEDICINE);

  if (!medicineExtension || !medicineExtension.extension) {
    return null;
  }

  const medicationExtensionDrugName = medicineExtension.extension.find(
    (ext) => ext.url === OPENMRS_FHIR_EXT_MEDICINE + '#drugName',
  );

  return medicationExtensionDrugName ? medicationExtensionDrugName.valueString : null;
}

// The FHIR server pages at 10 by default, which silently dropped the 11th and later medications of a
// prescription. Ask for a page big enough to hold a whole prescription (the server caps it at fhir2.paging.maximum).
const PRESCRIPTION_DETAILS_PAGE_SIZE = 100;

export function getPrescriptionDetailsEndpoint(encounterUuid: string): string {
  return `${fhirBaseUrl}/${PRESCRIPTION_DETAILS_ENDPOINT}?encounter=${encounterUuid}&_revinclude=MedicationDispense:prescription&_include=MedicationRequest:encounter&_count=${PRESCRIPTION_DETAILS_PAGE_SIZE}`;
}

export function getPrescriptionTableEndpoint(
  customPrescriptionsTableEndpoint: string,
  status: string,
  pageOffset: number,
  pageSize: number,
  date: string,
  patientSearchTerm: string,
  location: string,
): string {
  // use custom endpoint if provided, otherwise only include the "date" parameter when requesting "active" results

  const compiledUrl = template(
    customPrescriptionsTableEndpoint
      ? customPrescriptionsTableEndpoint
      : status === 'ACTIVE'
        ? '${restBaseUrl}/${PRESCRIPTIONS_TABLE_ENDPOINT}?_getpagesoffset=${pageOffset}&_count=${pageSize}&date=ge${date}&status=${status}' +
          (patientSearchTerm ? '&patientSearchTerm=${patientSearchTerm}' : '') +
          (location ? '&location=${location}' : '')
        : '${restBaseUrl}/${PRESCRIPTIONS_TABLE_ENDPOINT}?_getpagesoffset=${pageOffset}&_count=${pageSize}&status=${status}' +
          (patientSearchTerm ? '&patientSearchTerm=${patientSearchTerm}' : '') +
          (location ? '&location=${location}' : ''),
  );
  return compiledUrl({
    // a configured customPrescriptionsTableEndpoint may still be a fhir2 URL template
    fhirBaseUrl,
    restBaseUrl,
    PRESCRIPTIONS_TABLE_ENDPOINT,
    status,
    pageOffset,
    pageSize,
    date,
    patientSearchTerm,
    location,
  });
}

export function getQuantity(resource: MedicationRequest | MedicationDispense): Quantity {
  if (resource.resourceType == 'MedicationRequest') {
    return (resource as MedicationRequest).dispenseRequest?.quantity;
  }
  if (resource.resourceType == 'MedicationDispense') {
    return (resource as MedicationDispense).quantity;
  }
}

/**
 * Returns true/false whether the quantity units on all the resources are identical (or match)
 * @param resources
 */
export function getQuantityUnitsMatch(resources: Array<MedicationRequest | MedicationDispense>): boolean {
  if (resources) {
    const quantityUnitsArray = resources.map((resource) => getQuantity(resource)?.code).filter((quantity) => quantity);
    if (quantityUnitsArray.length > 0) {
      return quantityUnitsArray.every((element) => element === quantityUnitsArray[0]);
    } else {
      return true; // consider true if empty
    }
  } else {
    return true; // consider true if null
  }
}

export function getRefillsAllowed(resource: MedicationRequest | MedicationDispense): number {
  if (resource.resourceType == 'MedicationRequest') {
    return (resource as MedicationRequest).dispenseRequest?.numberOfRepeatsAllowed;
  } else {
    return null; // dispense doesn't have a "refills allowed" component
  }
}

/**
 * Given a refernece in format "MedicationReference/uuid" or just "uuid", returns just the uuid compoennt
 */
export function getUuidFromReference(reference: string): string {
  if (reference?.includes('/')) {
    return reference.split('/')[1];
  } else {
    return reference;
  }
}

/**
 * Returns true/false whether the most passed in medication dispense status is the most recent
 * @param medicationDispenses
 */
export function isMostRecentMedicationDispense(
  medicationDispense: MedicationDispense,
  medicationDispenses: Array<MedicationDispense>,
): boolean {
  const sorted = medicationDispenses?.sort(sortMedicationDispensesByWhenHandedOver);

  // prettier-ignore
  return medicationDispense &&
    sorted &&
    sorted.length > 0 &&
    sorted[0].id === medicationDispense.id ? true : false;
}

/**
 * Revalidated (reloads) both the prescription associated with the encounter uuid,
 * and the entire prescription table.
 *
 * The `mutate` must be the one obtained from `useSWRConfig()` in the calling component, not the
 * global `mutate` imported from `swr`. OpenMRS wraps every microfrontend in an `<SWRConfig>` with a
 * custom cache provider, so the global `mutate` (bound to SWR's default cache) does not see the
 * app's cached entries and would silently no-op.
 * @param mutate the cache-bound mutator from `useSWRConfig()`
 * @param encounterUuid
 */
export async function revalidate(mutate: ScopedMutator, encounterUuid: string) {
  await mutate(
    (key) =>
      typeof key === 'string' &&
      (key.startsWith(`${restBaseUrl}/${PRESCRIPTIONS_TABLE_ENDPOINT}`) ||
        key.startsWith(`${fhirBaseUrl}/${PRESCRIPTION_DETAILS_ENDPOINT}?encounter=${encounterUuid}`)),
  );
  dispensingStore.setState((state) => ({
    staleEncounterUuids: state.staleEncounterUuids.filter((uuid) => uuid !== encounterUuid),
  }));
}

/**
 * Mark the specified encounter as stale. The encounter will be unmarked on calling
 * revalidate() to reload the data associated with the encounter.
 */
export function markEncounterAsStale(encounterUuid: string) {
  dispensingStore.setState((state) => ({
    staleEncounterUuids: [...state.staleEncounterUuids, encounterUuid],
  }));
}

export function sortMedicationDispensesByWhenHandedOver(a: MedicationDispense, b: MedicationDispense): number {
  if (b.whenHandedOver === null) {
    return 1;
  } else if (a.whenHandedOver === null) {
    return -1;
  }
  const dateDiff = parseDate(b.whenHandedOver).getTime() - parseDate(a.whenHandedOver).getTime();
  if (dateDiff !== 0) {
    return dateDiff;
  } else {
    return a.id.localeCompare(b.id); // just to enforce a standard order if two dates are equals
  }
}

/**
 * A random v4 UUID. `crypto.randomUUID` only exists on secure pages (https or localhost), so
 * this falls back to `crypto.getRandomValues`, which is available everywhere.
 */
export function generateUuid(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The reason to show for a failed request: the server's own message when it sent one (e.g.
 * which batch ran out), otherwise the fallback if given, otherwise the generic fetch error.
 */
export function getErrorMessage(error: { message?: string; responseBody?: unknown }, fallback?: string): string {
  const responseBody = error?.responseBody as { error?: { message?: string } } | undefined;
  return responseBody?.error?.message || fallback || error?.message;
}

// we assume this is a free text dosage if none of the following are specified
export function calculateIsFreeTextDosage(dosageInstruction: DosageInstruction | null) {
  return (
    (!dosageInstruction?.doseAndRate || !dosageInstruction?.doseAndRate[0]?.doseQuantity?.value) &&
    !dosageInstruction?.timing?.code?.coding[0]?.code &&
    !dosageInstruction?.route
  );
}

const dispensingStore = createGlobalStore<DispensingStore>('dispensing-store', {
  staleEncounterUuids: [],
});

export function useStaleEncounterUuids() {
  return useStore(dispensingStore);
}

// the patient's name without the "(OpenMRS ID: ..., Age: ...)" the FHIR display adds, as lower case words
function getNameWords(patientDisplay: string): Array<string> {
  return (patientDisplay ?? '')
    .split('(')[0]
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
}

// position in the name where the words appear one after the other, each starting the name word, or -1
function findWordSequence(nameWords: Array<string>, sequence: Array<string>): number {
  for (let start = 0; start + sequence.length <= nameWords.length; start++) {
    if (sequence.every((word, i) => nameWords[start + i].startsWith(word))) {
      return start;
    }
  }
  return -1;
}

/**
 * How well a patient's name matches what was typed in the patient search: the lower, the better.
 * The position of the typed words in the name decides, so a name with the word first (the first name)
 * comes before one with it in the middle, which comes before one with it last. With several words:
 * the words in the order typed, then in the reverse order ("karan kumar" for "kumar karan"), then
 * all of them anywhere in the name, then only some of them.
 */
export function getPatientNameMatchRank(patientDisplay: string, searchTerm: string): number {
  const nameWords = getNameWords(patientDisplay);
  const typedWords = getNameWords(searchTerm);
  const inOrder = findWordSequence(nameWords, typedWords);
  if (inOrder >= 0) {
    return inOrder;
  }
  const reversed = findWordSequence(nameWords, [...typedWords].reverse());
  if (reversed >= 0) {
    return 100 + reversed;
  }
  const positions = typedWords.map((word) => nameWords.findIndex((nameWord) => nameWord.includes(word)));
  const found = positions.filter((position) => position >= 0);
  if (found.length === typedWords.length) {
    return 200 + Math.min(...found);
  }
  // some of the words, or matched on something other than the name (the identifier)
  return found.length > 0 ? 300 + Math.min(...found) : 400;
}
