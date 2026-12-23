/** Whether the phone layout is on, for what both layouts share and cannot be said with a `phone:` class. */
export const onPhone = (): boolean => document.documentElement.hasAttribute('data-phone');

/** A dialog that takes the whole screen of a phone, for lists with a search field. */
export const PHONE_PAGE = 'phone:h-(--phone-height) phone:bg-canvas phone:max-h-none phone:rounded-none phone:border-0 phone:pt-[env(safe-area-inset-top)] phone:data-[state=open]:animate-fade-in';
/** Sections of a dialog: a column beside its contents, on a phone a row of chips above them. */
export const PHONE_CHIP_ROW = 'phone:no-scrollbar phone:w-full phone:flex-row phone:gap-2 phone:overflow-x-auto phone:border-r-0 phone:px-4 phone:pt-1 phone:pb-3';
export const PHONE_CHIP = 'phone:w-auto phone:shrink-0 phone:rounded-full phone:bg-panel-hover phone:px-4 phone:text-[15px] phone:text-ink phone:aria-pressed:bg-ink phone:aria-pressed:text-canvas';
